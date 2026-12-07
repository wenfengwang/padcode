// Milestone 1 acceptance: Playwright drives the web UI; Paddock-side facts are read through the API.
// Usage on the build VM: M1_BASE_URL=... M1_PAIRING_URL=... PADDOCK_API_KEY=... PADDOCK_BASE_URL=... PADDOCK_PROJECT=... node m1.mjs [test ...]
// Tests: add-workspace connect thread recover samecheckout steer queue question model worktree pty retry-socket
import * as NodeCrypto from "node:crypto";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import { BASE_URL, OUT, chromium, log, pairedContext, saveLog, shot, step } from "./browser.mjs";
import { api, exec, sessionSummary, sessionsByKey } from "./paddock.mjs";

const REPO = process.env.M1_REPO_FOLDER ?? "Hello-World";
const only = new Set(process.argv.slice(2));
const want = (name) => (only.size === 0 && name !== "recover-restart") || only.has(name);
const results = [];
const record = (r) => {
  results.push(r);
  NodeFS.writeFileSync(`${OUT}/results.json`, JSON.stringify(results, null, 2));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, fn, timeoutMs = 120_000, everyMs = 1000) => {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < timeoutMs) {
    try {
      last = await fn();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    await sleep(everyMs);
  }
  throw new Error(
    `timed out waiting for ${what} (last: ${String(last?.message ?? last).slice(0, 200)})`,
  );
};

/**
 * There is no default repository. When the sidebar does not have REPO yet, the test adds it the
 * way a user does: "Add workspace" on the empty state opens the path field in the user's sandbox
 * (which creates the user's Paddock agent), the test clones M1_REPO_URL there through exec, and
 * the folder's path is entered as the new workspace.
 */
const REPO_URL = process.env.M1_REPO_URL ?? `https://github.com/octocat/${REPO}.git`;
async function addWorkspace(page) {
  await page.goto(BASE_URL, { waitUntil: "domcontentloaded" });
  const newThreadIn = page.getByRole("button", { name: `New thread in ${REPO}`, exact: true });
  const present = await newThreadIn
    .first()
    .waitFor({ timeout: 15_000 })
    .then(
      () => true,
      () => false,
    );
  if (present) return { added: false };
  await page
    .getByRole("button", { name: /^Add (project|workspace)$/ })
    .first()
    .click();
  const agent = await until("the workspace agent", () => findAgent().catch(() => undefined));
  const clone = await exec(
    agent.id,
    `cd /home/user/workspace && { test -d ${REPO}/.git || git clone ${REPO_URL} ${REPO}; }`,
  );
  if (clone.exitCode !== 0) throw new Error(`git clone failed: ${clone.stderr}`);
  const input = page.locator("[data-command-palette] input").first();
  await input.fill(`/home/user/workspace/${REPO}`);
  await page.keyboard.press("Enter");
  await newThreadIn.first().waitFor({ timeout: 120_000 });
  return { added: true, agentId: agent.id, url: REPO_URL };
}

async function findAgent() {
  for await (const agent of api.agents.list({ limit: 100 }))
    if (
      agent.metadata?.app === "paddock-code" &&
      (agent.metadata?.workspace === "default" || String(agent.metadata?.repo ?? "").includes(REPO))
    )
      return agent;
  throw new Error("no Padcode workspace agent");
}

const composer = (page) => page.locator('[data-testid="composer-editor"]').first();
const stopButton = (page) => page.getByRole("button", { name: "Stop generation" });
const assistantTexts = (page) =>
  page.locator('[data-message-role="assistant"] [data-thread-find-text]').allInnerTexts();
const userTexts = (page) =>
  page.locator('[data-message-role="user"] [data-user-message-body]').allInnerTexts();

async function newThread(page) {
  await page.goto(BASE_URL, { waitUntil: "domcontentloaded" });
  const button = page.getByRole("button", { name: `New thread in ${REPO}`, exact: true }).first();
  await button.waitFor({ timeout: 60_000 });
  await button.click();
  await composer(page).waitFor({ timeout: 30_000 });
}

async function type(page, text) {
  const editor = composer(page);
  await editor.click();
  await editor.pressSequentially(text, { delay: 5 });
}

async function send(page, text, { alternate = false } = {}) {
  await type(page, text);
  await page.keyboard.press(alternate ? "Control+Enter" : "Enter");
}

const threadIdFromUrl = (page) => {
  const parts = new URL(page.url()).pathname.split("/").filter(Boolean);
  return parts.at(-1);
};

async function waitIdle(page, timeoutMs = 240_000) {
  // Running: Stop is shown. Idle: Stop gone and no "working" row.
  await until(
    "the turn to start",
    async () => (await stopButton(page).count()) > 0,
    60_000,
    500,
  ).catch(() => {});
  await until(
    "the turn to end",
    async () =>
      (await stopButton(page).count()) === 0 &&
      (await page.locator('[data-timeline-row-kind="working"]').count()) === 0,
    timeoutMs,
    1000,
  );
  // The run is settled once the composer offers a plain send again (not "Steer"/"Queue message").
  await until(
    "the run to settle",
    async () =>
      (await page.getByRole("button", { name: "Submit message" }).count()) > 0 &&
      (await page.getByRole("button", { name: /^(Steer|Queue) message$/ }).count()) === 0,
    120_000,
    500,
  ).catch(() => {});
}

async function paddockSessionFor(agentId, threadId) {
  const sessions = await sessionsByKey(agentId, threadId);
  return { sessions, session: sessions[0] };
}

async function testConnect(page, agent) {
  const checks = {};
  checks.agent = { id: agent.id, sandbox: agent.sandbox, metadata: agent.metadata };
  const git = await exec(
    agent.id,
    `cd /home/user/workspace/${REPO} && git rev-parse --is-inside-work-tree && git log --oneline -1`,
  );
  checks.git = { exitCode: git.exitCode, stdout: git.stdout.trim() };
  if (git.exitCode !== 0) throw new Error(`git rev-parse failed: ${git.stderr}`);
  await page.goto(BASE_URL, { waitUntil: "domcontentloaded" });
  await page
    .getByRole("button", { name: `New thread in ${REPO}`, exact: true })
    .first()
    .waitFor({ timeout: 60_000 });
  checks.projectInSidebar = true;
  const picker = page.locator("[data-chat-provider-model-picker]").first();
  await picker.waitFor({ timeout: 30_000 });
  checks.modelPicker = (await picker.innerText()).replace(/\s+/g, " ");
  await picker.click();
  await page.waitForTimeout(1000);
  checks.pickerOptions = (await page.getByRole("option").allInnerTexts())
    .map((t) => t.replace(/\s+/g, " "))
    .slice(0, 10);
  await shot(page, "connect-picker");
  await page.keyboard.press("Escape");
  return checks;
}

async function testThread(page, agent) {
  const out = {};
  await newThread(page);
  await send(
    page,
    "Use the shell tool to run `ls -la` in the repository. Then explain in about 150 words what each entry is.",
  );
  const partials = new Set();
  const t0 = Date.now();
  await until(
    "a command row",
    async () => {
      const texts = await assistantTexts(page);
      if (texts.length) partials.add(texts.join("|").length);
      return (
        (await page.locator('[data-v2-item-type="command_execution"]').count()) > 0 ||
        (await page.getByRole("button", { name: /^Worked for/ }).count()) > 0
      );
    },
    180_000,
    300,
  );
  out.threadId = threadIdFromUrl(page);
  // Sample the streamed answer while the turn runs.
  while ((await stopButton(page).count()) > 0 && Date.now() - t0 < 240_000) {
    const texts = await assistantTexts(page);
    if (texts.length) partials.add(texts.join("|").length);
    await sleep(200);
  }
  await waitIdle(page);
  out.firstAnswer = (await assistantTexts(page)).at(-1);
  out.streamedLengths = [...partials].slice(0, 20);
  const worked = page.getByRole("button", { name: /^Worked for/ }).first();
  if (await worked.count()) await worked.click().catch(() => {});
  await sleep(500);
  out.commandRows = await page.locator('[data-v2-item-type="command_execution"]').count();
  out.commandRowText = (
    await page
      .locator('[data-v2-item-type="command_execution"]')
      .first()
      .innerText()
      .catch(() => "")
  )
    .replace(/\s+/g, " ")
    .slice(0, 200);
  await shot(page, "thread-1");
  if (out.streamedLengths.length < 2) log("note: fewer than two partial lengths sampled");

  await send(page, "Reply with exactly the word PONG and nothing else.");
  await waitIdle(page);
  out.followUpAnswer = (await assistantTexts(page)).at(-1);
  if (!/PONG/.test(out.followUpAnswer ?? ""))
    throw new Error(`follow-up answer was ${out.followUpAnswer}`);

  await send(page, "Use the shell tool to run `sleep 300` and wait for it to finish.");
  await until("Stop to appear", async () => (await stopButton(page).count()) > 0, 60_000, 500);
  await until(
    "the sleep command row",
    async () =>
      (await page.locator('[data-v2-item-type="command_execution"]').count()) > out.commandRows,
    120_000,
    500,
  ).catch(() => {});
  await sleep(3000);
  await stopButton(page).click();
  await until("Stop to disappear", async () => (await stopButton(page).count()) === 0, 60_000, 500);
  await shot(page, "thread-2-stopped");

  await page.reload({ waitUntil: "domcontentloaded" });
  await composer(page).waitFor({ timeout: 60_000 });
  await sleep(3000);
  out.afterReload = {
    user: await userTexts(page),
    assistant: (await assistantTexts(page)).map((t) => t.slice(0, 120)),
  };
  await shot(page, "thread-3-reloaded");
  if (out.afterReload.user.length < 3)
    throw new Error(`history shows ${out.afterReload.user.length} user messages`);

  const { sessions, session } = await paddockSessionFor(agent.id, out.threadId);
  out.paddockSessions = sessions.map((s) => ({ id: s.id, key: s.key, cwd: s.cwd }));
  if (sessions.length !== 1)
    throw new Error(`${sessions.length} Paddock sessions for the thread key`);
  const summary = await sessionSummary(agent.id, session.id);
  out.paddock = {
    userText: summary.userText,
    userStop: summary.userStop,
    turnsEnded: summary.turnsEnded,
  };
  if (summary.userText !== 3 || summary.userStop !== 1 || summary.turnsEnded.at(-1) !== "stopped")
    throw new Error(`unexpected Paddock session facts ${JSON.stringify(out.paddock)}`);
  return out;
}

async function testSameCheckout(page, agent) {
  const out = {};
  const marker = `X-${NodeCrypto.randomBytes(4).toString("hex")}`;
  out.marker = marker;
  await newThread(page);
  await send(
    page,
    `Use the shell tool to run exactly: echo ${marker} >> README   (in the repository root). Then say done.`,
  );
  await waitIdle(page);
  out.threadId = threadIdFromUrl(page);
  out.threadUrl = page.url();
  const tail = await exec(
    agent.id,
    `cd /home/user/workspace/${REPO} && tail -1 README && sha256sum README`,
  );
  out.sandboxTail = tail.stdout.trim();
  if (!tail.stdout.includes(marker))
    throw new Error(`README does not end with the marker: ${tail.stdout}`);

  // (a) Files: Ctrl+P, README.
  await page.keyboard.press("Control+p");
  await page.getByPlaceholder("Search files…").fill("README");
  await page
    .getByRole("option", { name: /README/ })
    .first()
    .click();
  const fileLines = await until(
    "README in the file view",
    async () => {
      const lines = await page.locator("diffs-container [data-line]").allInnerTexts();
      return lines.some((l) => l.includes(marker)) ? lines : undefined;
    },
    60_000,
  );
  out.fileViewHasMarker = true;
  await shot(page, "same-a-file");
  // The view shows the file as lines; the bytes it served are those lines joined by newlines
  // (a final empty line is the file's trailing newline).
  const lines = fileLines.map((l) => l.replace(/\n$/, ""));
  const candidates = [lines.join("\n"), `${lines.join("\n")}\n`];
  out.sandboxSha256 = tail.stdout.trim().split("\n").at(-1).split(/\s+/)[0];
  out.fileViewSha256 =
    candidates
      .map((c) => NodeCrypto.createHash("sha256").update(c).digest("hex"))
      .find((h) => h === out.sandboxSha256) ??
    NodeCrypto.createHash("sha256").update(candidates[0]).digest("hex");
  out.shaEqual = out.fileViewSha256 === out.sandboxSha256;
  if (!out.shaEqual) throw new Error("the file view's bytes differ from the sandbox file");

  // (b) Diff panel.
  // The right panel's "Add panel surface" menu opens a Diff surface (the Files surface is open).
  const add = page.getByRole("button", { name: "Add panel surface" }).first();
  if (!(await add.count())) await page.getByRole("button", { name: "Toggle right panel" }).click();
  await add.click();
  await page.getByRole("menuitem", { name: /^Diff/ }).first().click();
  await sleep(2000);
  // The turn's own diff (checkpoint refs captured by git through exec): scope "Latest turn".
  await page
    .getByRole("button", { name: /^Diff scope:/ })
    .first()
    .click();
  await page.getByText("Latest turn", { exact: true }).first().click();
  await sleep(1500);
  out.diffScope = await page
    .getByRole("button", { name: /^Diff scope:/ })
    .first()
    .getAttribute("aria-label");
  const expandAll = page.getByRole("button", { name: "Expand all files" });
  if (await expandAll.count()) await expandAll.first().click();
  const expandReadme = page.getByRole("button", { name: /^Expand .*README/ });
  if (await expandReadme.count())
    await expandReadme
      .first()
      .click()
      .catch(() => {});
  await shot(page, "same-b-diff-open");
  const additions = await until(
    "the +marker hunk",
    async () => {
      const lines = await page
        .locator('diffs-container [data-line-type="change-addition"]')
        .allInnerTexts();
      return lines.some((l) => l.includes(marker)) ? lines : undefined;
    },
    60_000,
  );
  out.diffAddition = additions.find((l) => l.includes(marker));
  await shot(page, "same-b-diff");

  // (c) Terminal: run in the sandbox shell, read the results back through Paddock.
  await page.getByRole("button", { name: "Toggle terminal drawer" }).click();
  const input = page.getByLabel("Terminal input").first();
  await input.waitFor({ state: "attached", timeout: 30_000 });
  const checkFile = `/tmp/m1-term-${marker}`;
  await until(
    "the terminal to run the check",
    async () => {
      await input.focus();
      await page.keyboard.type(`tail -1 README > ${checkFile}; pwd >> ${checkFile}\n`, {
        delay: 10,
      });
      await sleep(2000);
      const r = await exec(agent.id, `cat ${checkFile} 2>/dev/null`);
      return r.exitCode === 0 && r.stdout.includes(marker) ? r.stdout : undefined;
    },
    90_000,
    3000,
  ).then((stdout) => {
    const [line, pwd] = stdout.trim().split("\n");
    out.terminal = { tail: line, pwd };
  });
  await shot(page, "same-c-terminal");
  const { session } = await paddockSessionFor(agent.id, out.threadId);
  out.sessionCwd = session?.cwd;
  if (out.terminal.pwd !== session?.cwd)
    throw new Error(`terminal pwd ${out.terminal.pwd} != session cwd ${session?.cwd}`);
  return out;
}

async function testRecover(browser, state, agent, { restart = false } = {}) {
  const out = {};
  const a = await browser.newContext({
    storageState: state,
    viewport: { width: 1440, height: 900 },
  });
  const pageA = await a.newPage();
  await newThread(pageA);
  await send(
    pageA,
    "Use the shell tool to run: for i in $(seq 1 15); do echo tick $i; sleep 2; done   Then write a three-sentence summary of what you ran and end with the word FINISHED.",
  );
  await until("the turn to run", async () => (await stopButton(pageA).count()) > 0, 60_000, 500);
  out.threadId = threadIdFromUrl(pageA);
  out.threadUrl = pageA.url();
  await sleep(4000);
  await a.setOffline(true);
  await a.close();
  out.browserAOffline = true;
  if (restart) {
    // Variant: restart the T3 server mid-turn (a new Cloud Run revision). The adapter resumes the
    // session stream from the running turn's start; the final message must still arrive.
    const t0 = Date.now();
    log(`restarting the server: ${process.env.M1_RESTART_CMD}`);
    NodeChildProcess.execSync(process.env.M1_RESTART_CMD, { stdio: "inherit" });
    out.restartMs = Date.now() - t0;
  }
  const b = await browser.newContext({
    storageState: state,
    viewport: { width: 1440, height: 900 },
  });
  const pageB = await b.newPage();
  await pageB.goto(out.threadUrl, { waitUntil: "domcontentloaded" });
  await composer(pageB).waitFor({ timeout: 60_000 });
  out.bSawRunning =
    (await stopButton(pageB).count()) > 0 ||
    (await pageB.locator('[data-timeline-row-kind="working"]').count()) > 0;
  await shot(pageB, "recover-b-running");
  await waitIdle(pageB, 300_000);
  out.finalAnswer = (await assistantTexts(pageB)).at(-1);
  await shot(pageB, "recover-b-final");
  out.sidebarTitle = (
    await pageB
      .locator("[data-thread-item]")
      .first()
      .innerText()
      .catch(() => "")
  )
    .replace(/\s+/g, " ")
    .slice(0, 120);
  await b.close();
  if (!/FINISHED/.test(out.finalAnswer ?? ""))
    throw new Error(`final answer missing: ${out.finalAnswer}`);
  return out;
}

async function testSteer(page, agent) {
  const out = {};
  await newThread(page);
  await send(
    page,
    "Use the shell tool to run: for i in $(seq 1 20); do echo $i; sleep 1; done   Then reply DONE.",
  );
  await until("the turn to run", async () => (await stopButton(page).count()) > 0, 60_000, 500);
  out.threadId = threadIdFromUrl(page);
  await sleep(5000);
  await send(page, "Also, at the end, include the word STEERED in your reply.");
  await waitIdle(page, 300_000);
  out.answer = (await assistantTexts(page)).at(-1);
  const { session } = await paddockSessionFor(agent.id, out.threadId);
  const s = await sessionSummary(agent.id, session.id);
  out.accepted = s.accepted;
  out.turnsStarted = s.turnsStarted;
  const turns = new Set(s.accepted.map((a) => a.turnId));
  out.sameTurn = s.accepted.length === 2 && turns.size === 1;
  if (!out.sameTurn)
    throw new Error(`steer not delivered into the running turn: ${JSON.stringify(s.accepted)}`);
  return out;
}

async function testQueue(page, agent) {
  const out = {};
  await newThread(page);
  await send(page, "Use the shell tool to run: sleep 15   Then reply FIRST.");
  await until("the turn to run", async () => (await stopButton(page).count()) > 0, 60_000, 500);
  out.threadId = threadIdFromUrl(page);
  await sleep(3000);
  await send(page, "Reply with exactly SECOND.", { alternate: true });
  await sleep(2000);
  const { session } = await paddockSessionFor(agent.id, out.threadId);
  const early = await sessionSummary(agent.id, session.id);
  out.userTextWhileRunning = early.userText;
  await waitIdle(page, 300_000);
  await until(
    "the queued run",
    async () => /SECOND/.test((await assistantTexts(page)).at(-1) ?? ""),
    240_000,
    2000,
  );
  const s = await sessionSummary(agent.id, session.id);
  out.accepted = s.accepted;
  out.turnsEnded = s.turnsEnded;
  if (out.userTextWhileRunning !== 1)
    throw new Error("the queued message reached Paddock before turn.ended");
  if (new Set(s.accepted.map((a) => a.turnId)).size !== 2)
    throw new Error("queued message did not start a new turn");
  return out;
}

async function testQuestion(page, agent, { mode = "answer" } = {}) {
  const out = {};
  await newThread(page);
  await send(
    page,
    "Before doing anything, use your AskUserQuestion tool to ask me which color I prefer, with the options Red and Blue. Then reply with the color I chose in uppercase.",
  );
  const option = page.getByRole("button", { name: /^Blue\b/ }).first();
  await until("the question panel", async () => (await option.count()) > 0, 180_000, 1000);
  out.threadId = threadIdFromUrl(page);
  await shot(page, `question-${mode}-panel`);
  // Paddock can close a live question unanswered, so T3 offers "Dismiss" beside Stop.
  const dismissButton = page.locator("[data-pending-user-input-dismiss]");
  out.dismissOffered = (await dismissButton.count()) > 0;
  if (mode === "stop") {
    await stopButton(page).click();
  } else if (mode === "dismiss") {
    if (out.dismissOffered) await dismissButton.first().click();
  } else {
    await option.click();
    const submit = page.getByRole("button", { name: /^Submit answers?$/ });
    if (await submit.count())
      await submit
        .first()
        .click()
        .catch(() => {});
  }
  await waitIdle(page, 240_000);
  out.answer = (await assistantTexts(page)).at(-1);
  const { session } = await paddockSessionFor(agent.id, out.threadId);
  const s = await sessionSummary(agent.id, session.id);
  out.questions = s.questions.map((q) => ({
    type: q.type,
    by: q.data.by,
    answers: q.data.answers,
  }));
  out.turnsEnded = s.turnsEnded;
  out.panelGone = (await page.getByRole("button", { name: /^Blue\b/ }).count()) === 0;
  const answered = s.questions.find((q) => q.type === "session.question.answered");
  if (mode !== "answer" && !out.dismissOffered)
    throw new Error(`no dismiss control on a live question: ${JSON.stringify(out)}`);
  if (mode === "stop") {
    if (answered || s.turnsEnded.at(-1) !== "stopped" || !out.panelGone)
      throw new Error(`stop with a pending question: ${JSON.stringify(out)}`);
  } else if (mode === "dismiss") {
    // A dismissal answers the question empty; the agent's turn goes on instead of stopping.
    if (
      answered?.data.by !== "dismissed" ||
      s.turnsEnded.length === 0 ||
      s.turnsEnded.at(-1) === "stopped" ||
      !out.panelGone
    )
      throw new Error(`question not dismissed as expected: ${JSON.stringify(out)}`);
  } else if (!answered || answered.data.by !== "user")
    throw new Error(`question not answered as expected: ${JSON.stringify(out.questions)}`);
  return out;
}

async function testModel(page, agent) {
  const out = {};
  await newThread(page);
  await send(page, "Reply with exactly ONE.");
  await waitIdle(page);
  out.threadId = threadIdFromUrl(page);
  const picker = page.locator("[data-chat-provider-model-picker]").first();
  await picker.click();
  await page
    .getByRole("option", { name: /claude-haiku-5-5/ })
    .first()
    .click();
  await sleep(500);
  await page.keyboard.press("Escape");
  await sleep(500);
  await send(page, "Reply with exactly TWO.");
  await waitIdle(page);
  const { session } = await paddockSessionFor(agent.id, out.threadId);
  const fresh = await api.sessions.get(session.id);
  out.liveModel = fresh.live?.model;
  out.configModel = fresh.config?.model;
  const s = await sessionSummary(agent.id, session.id);
  out.configApplied = s.models;
  if (!/haiku/i.test(`${out.liveModel} ${out.configModel}`))
    throw new Error(`model is ${out.liveModel}/${out.configModel}`);
  return out;
}

async function testWorktree(page, agent) {
  const out = {};
  await page.goto(BASE_URL, { waitUntil: "domcontentloaded" });
  await page
    .getByRole("button", { name: `New thread in ${REPO}`, exact: true })
    .first()
    .click();
  await composer(page).waitFor();
  await page.getByRole("combobox", { name: "Workspace", exact: true }).click();
  await page.getByRole("option", { name: "New worktree", exact: true }).click();
  await send(
    page,
    "Use the shell tool to run `pwd && git rev-parse --abbrev-ref HEAD` and tell me the output.",
  );
  await waitIdle(page, 300_000);
  out.threadId = threadIdFromUrl(page);
  out.answer = (await assistantTexts(page)).at(-1);
  const { session } = await paddockSessionFor(agent.id, out.threadId);
  out.sessionCwd = session?.cwd;
  const wt = await exec(agent.id, `cd /home/user/workspace/${REPO} && git worktree list`);
  out.worktrees = wt.stdout.trim();
  if (!session?.cwd || session.cwd === `/home/user/workspace/${REPO}`)
    throw new Error(`session cwd ${session?.cwd} is not a worktree`);
  return out;
}

async function testPty(page, agent) {
  const out = {};
  await newThread(page);
  await page.getByRole("button", { name: "Toggle terminal drawer" }).click();
  const input = page.getByLabel("Terminal input").first();
  await input.waitFor({ state: "attached", timeout: 30_000 });
  const mark = `pty-${NodeCrypto.randomBytes(3).toString("hex")}`;
  await until(
    "the terminal to run",
    async () => {
      await input.focus();
      await page.keyboard.type(`echo ${mark} > /tmp/${mark}\n`, { delay: 10 });
      await sleep(2000);
      return (await exec(agent.id, `cat /tmp/${mark} 2>/dev/null`)).stdout.includes(mark);
    },
    90_000,
    3000,
  );
  const ptys = [];
  for await (const p of api.sandbox.pty.list(agent.id)) ptys.push(p);
  out.ptys = ptys.map((p) => ({ id: p.id, state: p.state, cwd: p.cwd, attached: p.attached }));
  // Reattach: a reload opens a new connection to the same PTY; its scrollback holds the echo.
  await page.reload({ waitUntil: "domcontentloaded" });
  await composer(page).waitFor({ timeout: 60_000 });
  // Attach again to the running PTYs (the mark is unique) and read their scrollback.
  const candidates = ptys.filter((p) => p.state === "running");
  if (candidates.length === 0) throw new Error("no running PTY in the sandbox");
  let scrollback = "";
  for (const pty of candidates) {
    const conn = await api.sandbox.pty.attach(agent.id, pty.id);
    const reader = (async () => {
      for await (const frame of conn)
        if (frame.type === "output") scrollback += Buffer.from(frame.data).toString("utf8");
    })();
    await sleep(3000);
    conn.close();
    await reader.catch(() => {});
    if (scrollback.includes(mark)) {
      out.ptyId = pty.id;
      break;
    }
    scrollback = "";
  }
  out.scrollbackHasMark = scrollback.includes(mark);
  if (!out.scrollbackHasMark)
    throw new Error("reattach scrollback does not show the earlier command");
  return out;
}

const browser = await chromium.launch();
let state = NodeFS.existsSync(`${OUT}/state.json`) ? `${OUT}/state.json` : undefined;
const { context, page } = await pairedContext(
  browser,
  process.env.M1_PAIRING_URL ? { pairingUrl: process.env.M1_PAIRING_URL } : { storageState: state },
);
state = `${OUT}/state.json`;
await context.storageState({ path: state });
if (want("add-workspace")) record(await step("add-workspace", () => addWorkspace(page)));
const agent = await findAgent();
log(`agent ${agent.id} base ${BASE_URL}`);

const run = async (name, fn) => {
  if (!want(name)) return;
  const r = await step(name, fn);
  if (!r.ok) await shot(page, `fail-${name}`);
  record(r);
};
await run("connect", () => testConnect(page, agent));
await run("thread", () => testThread(page, agent));
await run("samecheckout", () => testSameCheckout(page, agent));
await run("recover", () => testRecover(browser, state, agent));
await run("recover-restart", () => testRecover(browser, state, agent, { restart: true }));
await run("steer", () => testSteer(page, agent));
await run("queue", () => testQueue(page, agent));
await run("question", () => testQuestion(page, agent));
await run("question-stop", () => testQuestion(page, agent, { mode: "stop" }));
await run("question-dismiss", () => testQuestion(page, agent, { mode: "dismiss" }));
await run("model", () => testModel(page, agent));
await run("worktree", () => testWorktree(page, agent));
await run("pty", () => testPty(page, agent));
saveLog("m1");
await browser.close();
console.log(
  JSON.stringify(
    results.map((r) => ({ name: r.name, ok: r.ok, error: r.error })),
    null,
    2,
  ),
);
