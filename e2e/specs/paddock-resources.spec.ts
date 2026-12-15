import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

import { readStack } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const authorization = { authorization: `Bearer ${credential}` };
const agentName = "rb-e2e-resources";
const RED_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGO4o6GBFTEMLQkAe3tLAfuiUfAAAAAASUVORK5CYII=",
  "base64",
);

test.use({ baseURL: stack.webUrl });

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

async function writeFile(
  request: APIRequestContext,
  agentId: string,
  path: string,
  data: Buffer | string,
) {
  const response = await request.put(
    `${stack.paddockUrl}/v1/agents/${agentId}/files/${path.split("/").map(encodeURIComponent).join("/")}`,
    { headers: { ...authorization, "content-type": "application/octet-stream" }, data },
  );
  expect(response.ok(), await response.text()).toBe(true);
}

test("previews and saves a sent attachment, and shows an agent's image file", async ({
  page,
  request,
}) => {
  test.setTimeout(300_000);
  await signIn(page);
  const marker = `resources-${NodeCrypto.randomUUID().slice(0, 8)}`;

  await page.goto("/");
  await expect(page).toHaveURL(/\/draft\//, { timeout: 60_000 });
  await page
    .locator('input[type="file"]')
    .first()
    .setInputFiles([{ name: "report.txt", mimeType: "text/plain", buffer: Buffer.from(marker) }]);
  await expect(page.getByRole("button", { name: /^File attachment, report\.txt/ })).toHaveCount(1, {
    timeout: 30_000,
  });
  const editor = page.locator('[contenteditable="true"]').first();
  await editor.click();
  await editor.press("End");
  await editor.pressSequentially(" Reply with exactly the word RESOURCES-OK and nothing else.");
  await editor.press("Enter");
  await expect(page).toHaveURL(/\/agt_[^/]+\/ses_/, { timeout: 60_000 });
  const agentId = /\/(agt_[^/]+)\/ses_/.exec(page.url())![1]!;
  await writeFile(request, agentId, `${marker}/logo.png`, RED_PNG);

  const conversation = page.getByRole("region", { name: "Conversation" });
  const chip = conversation.getByRole("button", { name: /^File attachment, report\.txt/ });
  await expect(chip.first()).toBeVisible({ timeout: 60_000 });
  await chip.first().click();
  await expect(page.getByText(marker, { exact: true }).first()).toBeVisible({ timeout: 60_000 });
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Save file" }).first().click(),
  ]);
  expect(download.suggestedFilename()).toBe("report.txt");
  expect(NodeFS.readFileSync(await download.path(), "utf8")).toBe(marker);

  await page.getByRole("button", { name: "Add panel surface" }).click();
  await page.getByRole("menuitem", { name: /^Files/ }).click();
  const tree = page.getByRole("tree");
  await expect(tree.getByRole("treeitem", { name: marker })).toBeVisible({ timeout: 60_000 });
  await tree.getByRole("treeitem", { name: marker }).click();
  await expect(tree.getByRole("treeitem", { name: "logo.png" })).toBeVisible({ timeout: 30_000 });
  await tree.getByRole("treeitem", { name: "logo.png" }).click();
  const image = page.locator('img[src^="blob:"]').first();
  await expect(image).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => image.evaluate((node: HTMLImageElement) => node.naturalWidth)).toBe(8);

  await request.delete(`${stack.paddockUrl}/v1/agents/${agentId}/files/${marker}?recursive=true`, {
    headers: authorization,
  });
});

function silentWav(samples: number): Buffer {
  const wav = Buffer.alloc(44 + samples, 128);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + samples, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(8000, 28);
  wav.writeUInt16LE(1, 32);
  wav.writeUInt16LE(8, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(samples, 40);
  return wav;
}

test("plays the video and audio a user sent", async ({ page }) => {
  test.setTimeout(300_000);
  await signIn(page);
  await page.goto("/");
  await expect(page).toHaveURL(/\/draft\//, { timeout: 60_000 });
  const clip = Buffer.from(
    await page.evaluate(async () => {
      const canvas = document.createElement("canvas");
      canvas.width = 16;
      canvas.height = 16;
      const context = canvas.getContext("2d")!;
      const recorder = new MediaRecorder(canvas.captureStream(10), { mimeType: "video/webm" });
      const chunks: Blob[] = [];
      recorder.ondataavailable = (event) => chunks.push(event.data);
      const stopped = new Promise((resolve) => (recorder.onstop = resolve));
      recorder.start();
      for (let frame = 0; frame < 10; frame += 1) {
        context.fillStyle = frame % 2 === 0 ? "red" : "blue";
        context.fillRect(0, 0, 16, 16);
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
      recorder.stop();
      await stopped;
      return Array.from(new Uint8Array(await new Blob(chunks).arrayBuffer()));
    }),
  );
  await page
    .locator('input[type="file"]')
    .first()
    .setInputFiles([
      { name: "clip.webm", mimeType: "video/webm", buffer: clip },
      { name: "note.wav", mimeType: "audio/wav", buffer: silentWav(8000) },
    ]);
  await expect(page.getByRole("button", { name: /note\.wav/ }).first()).toBeVisible({
    timeout: 30_000,
  });
  const editor = page.locator('[contenteditable="true"]').first();
  await editor.click();
  await editor.press("End");
  await editor.pressSequentially(" Reply with exactly the word MEDIA-OK and nothing else.");
  await editor.press("Enter");
  await expect(page).toHaveURL(/\/agt_[^/]+\/ses_/, { timeout: 60_000 });
  await page.reload();

  const conversation = page.getByRole("region", { name: "Conversation" });
  const video = conversation.locator('video[src^="blob:"]').first();
  await expect(video).toBeAttached({ timeout: 60_000 });
  await expect.poll(() => video.evaluate((node: HTMLVideoElement) => node.videoWidth)).toBe(16);
  const audio = conversation.locator('audio[src^="blob:"]').first();
  await expect(audio).toBeAttached({ timeout: 60_000 });
  await expect.poll(() => audio.evaluate((node: HTMLAudioElement) => node.duration)).toBe(1);
});
