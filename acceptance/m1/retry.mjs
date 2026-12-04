// m1-retry (plan §10 item 3): retry the first send after a lost response, at three fault points.
//   node retry.mjs a   drop the browser socket after the dispatch frame, before its answer
//   node retry.mjs b   the server drops Paddock's send response; the SDK retries (needs a server
//                      started with PADDOCK_FAULT_DROP_SEND_RESPONSES=1)
//   node retry.mjs c   the server exits right after the send; it is restarted (needs
//                      M1_RESTART_CMD, and a server started with PADDOCK_FAULT_EXIT_AFTER_SEND)
// Asserts: 1 T3 thread with 1 user message, 1 Paddock session for its key, exactly one
// message.queued and one message.accepted for the message, one harness turn.
import { execSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { BASE_URL, OUT, chromium, log, pairedContext, shot } from "./browser.mjs";
import { api, sessionSummary, sessionsByKey } from "./paddock.mjs";

const mode = process.argv[2] ?? "a";
const REPO = process.env.M1_REPO_FOLDER ?? "Hello-World";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, fn, timeoutMs = 120_000, everyMs = 1000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {}
    await sleep(everyMs);
  }
  throw new Error(`timed out waiting for ${what}`);
};

const browser = await chromium.launch();
const { context, page } = await pairedContext(browser, { storageState: `${OUT}/state.json` });
let faults = 0;
if (mode === "a") {
  await context.routeWebSocket(/\/ws/, (ws) => {
    const server = ws.connectToServer();
    let tripped = false;
    ws.onMessage((message) => {
      const text = typeof message === "string" ? message : Buffer.from(message).toString("latin1");
      server.send(message);
      if (!tripped && faults === 0 && /orchestration\.(dispatchCommand|launchThread)/.test(text) && /message\.dispatch|launch/.test(text)) {
        tripped = true;
        faults++;
        log(`fault a: forwarded a dispatch frame (${text.length} bytes), dropping the answer and closing the socket`);
        setTimeout(() => ws.close({ code: 1006, reason: "m1 fault injection" }).catch(() => {}), 300);
      }
    });
    server.onMessage((message) => {
      if (tripped) return; // the answer to the dispatch, and anything after it, is lost
      ws.send(message);
    });
  });
}

const agent = await (async () => {
  for await (const a of api.agents.list({ limit: 100 }))
    if (a.metadata?.app === "paddock-code" && String(a.metadata?.repo ?? "").includes(REPO)) return a;
})();
const marker = `RETRY-${mode.toUpperCase()}-${Date.now().toString(36)}`;
await page.goto(BASE_URL, { waitUntil: "domcontentloaded" });
await page.getByRole("button", { name: `New thread in ${REPO}`, exact: true }).first().click();
const editor = page.locator('[data-testid="composer-editor"]').first();
await editor.waitFor();
await editor.click();
await editor.pressSequentially(`Reply with exactly ${marker} and nothing else.`, { delay: 5 });
await page.keyboard.press("Enter");
if (mode === "c") {
  await sleep(8000);
  log(`restarting the server: ${process.env.M1_RESTART_CMD}`);
  execSync(process.env.M1_RESTART_CMD, { stdio: "inherit" });
}
const answer = await until(
  "the answer",
  async () => {
    const texts = await page.locator('[data-message-role="assistant"] [data-thread-find-text]').allInnerTexts();
    return texts.find((t) => t.includes(marker));
  },
  300_000,
  2000,
);
await sleep(3000);
const threadId = new URL(page.url()).pathname.split("/").filter(Boolean).at(-1);
await page.reload({ waitUntil: "domcontentloaded" });
await editor.waitFor({ timeout: 60_000 });
await sleep(3000);
const userMessages = (await page.locator('[data-message-role="user"] [data-user-message-body]').allInnerTexts()).filter((t) => t.includes(marker));
await shot(page, `retry-${mode}`);
const sessions = await sessionsByKey(agent.id, threadId);
const summary = sessions[0] ? await sessionSummary(agent.id, sessions[0].id) : undefined;
const queued = summary?.queued.filter((q) => q.kind === "user.text") ?? [];
const result = {
  mode,
  faultsInjected: mode === "a" ? faults : "server-side",
  threadId,
  answer,
  t3UserMessages: userMessages.length,
  paddockSessions: sessions.length,
  messageQueued: queued.length,
  messageAccepted: summary?.accepted.length,
  turnsStarted: summary?.turnsStarted,
  turnsEnded: summary?.turnsEnded,
};
result.ok =
  result.t3UserMessages === 1 && result.paddockSessions === 1 && result.messageQueued === 1 &&
  result.messageAccepted === 1 && result.turnsStarted === 1 && (mode !== "a" || faults === 1);
log(JSON.stringify(result));
writeFileSync(`${OUT}/retry-${mode}.json`, JSON.stringify(result, null, 2));
await browser.close();
process.exit(result.ok ? 0 : 1);
