import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

import { readStack } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const agentName = "rb-e2e-stopq";

test.use({ baseURL: stack.webUrl });

interface InputItem {
  readonly kind: "input";
  readonly state: "queued" | "accepted" | "cancelled" | "refused";
  readonly message: { readonly text?: string | null };
}

interface SessionView {
  readonly summary: { readonly running: boolean };
  readonly turns: ReadonlyArray<{
    readonly id: string;
    readonly items: ReadonlyArray<{ readonly kind: string; readonly state?: string }>;
  }>;
  readonly queue: ReadonlyArray<InputItem>;
  readonly items: ReadonlyArray<unknown>;
}

async function view(request: APIRequestContext, sessionId: string): Promise<SessionView> {
  const response = await request.get(`${stack.paddockUrl}/v1/sessions/${sessionId}/view`, {
    headers: { authorization: `Bearer ${credential}` },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()) as SessionView;
}

function inputState(session: SessionView, marker: string): InputItem["state"] | null {
  const items = [
    ...session.queue,
    ...session.items,
    ...session.turns.flatMap((turn) => turn.items),
  ];
  const input = items.find(
    (item): item is InputItem =>
      (item as { kind?: string }).kind === "input" &&
      ((item as InputItem).message.text ?? "").includes(marker),
  );
  return input?.state ?? null;
}

async function signIn(page: Page): Promise<string> {
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  const listed = await page.request.get(`${stack.apiUrl}/paddock/agents`);
  expect(listed.status()).toBe(200);
  const { data } = (await listed.json()) as {
    data: { id: string; metadata: Record<string, unknown> }[];
  };
  const existing = data.find((agent) => agent.metadata.name === agentName);
  if (existing) return existing.id;
  const created = await page.request.post(`${stack.apiUrl}/paddock/agents`, {
    data: { name: agentName },
  });
  expect(created.status()).toBe(200);
  return ((await created.json()) as { id: string }).id;
}

async function send(page: Page, text: string) {
  const editor = page.locator('[contenteditable="true"]').first();
  await editor.click();
  await editor.pressSequentially(text);
  await editor.press("Enter");
}

test("a stop takes effect during the running tool, shows the queued follow-up as cancelled and starts no new turn", async ({
  page,
  request,
}) => {
  test.setTimeout(600_000);
  const agentId = await signIn(page);
  const created = await request.post(`${stack.paddockUrl}/v1/agents/${agentId}/sessions`, {
    headers: { authorization: `Bearer ${credential}` },
    data: {
      message: {
        text: "Use the Bash tool to run exactly `sleep 120`. When it finishes, reply with exactly SLEEP-DONE.",
      },
    },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const { session } = (await created.json()) as { session: { id: string } };
  await page.goto(`/${agentId}/${session.id}`);
  const conversation = page.getByRole("region", { name: "Conversation" });
  await expect
    .poll(
      async () =>
        (await view(request, session.id)).turns.some((turn) =>
          turn.items.some((item) => item.kind === "tool_call" && item.state === "running"),
        ),
      { timeout: 180_000 },
    )
    .toBe(true);

  await send(page, "STOPQ-FIRST reply with exactly FIRST-OK.");
  await expect
    .poll(async () => inputState(await view(request, session.id), "STOPQ-FIRST"), {
      timeout: 30_000,
    })
    .toBe("queued");
  await send(page, "STOPQ-SECOND reply with exactly SECOND-OK.");
  await expect
    .poll(async () => inputState(await view(request, session.id), "STOPQ-SECOND"), {
      timeout: 30_000,
    })
    .toBe("queued");

  await page.getByRole("button", { name: "Stop generation", exact: true }).click();
  await expect
    .poll(async () => (await view(request, session.id)).summary.running, { timeout: 30_000 })
    .toBe(false);
  const stopped = await view(request, session.id);
  const toolStates = stopped.turns.flatMap((turn) =>
    turn.items.flatMap((item) => (item.kind === "tool_call" ? [item.state] : [])),
  );
  expect(toolStates.length).toBeGreaterThan(0);
  expect(toolStates).not.toContain("completed");
  const first = inputState(stopped, "STOPQ-FIRST");
  expect(["accepted", "cancelled"]).toContain(first);
  expect(inputState(stopped, "STOPQ-SECOND")).toBe("cancelled");

  const secondRow = conversation
    .locator("[data-timeline-row-id]")
    .filter({ hasText: "STOPQ-SECOND reply with exactly SECOND-OK." });
  await expect(secondRow).toHaveCount(1, { timeout: 30_000 });
  await expect(secondRow).toContainText("Cancelled");
  const firstRow = conversation
    .locator("[data-timeline-row-id]")
    .filter({ hasText: "STOPQ-FIRST reply with exactly FIRST-OK." });
  await expect(firstRow).toHaveCount(1);
  if (first === "accepted") await expect(firstRow).not.toContainText("Cancelled");
  else await expect(firstRow).toContainText("Cancelled");

  const turns = stopped.turns.length;
  await page.waitForTimeout(10_000);
  const later = await view(request, session.id);
  expect(later.summary.running).toBe(false);
  expect(later.turns.length).toBe(turns);
  await expect(conversation.getByText("SECOND-OK", { exact: true })).toHaveCount(0);
});
