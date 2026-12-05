// Playwright helpers for the milestone 1 acceptance run against the unchanged web UI.
import * as NodeModule from "node:module";
import * as NodeFS from "node:fs";
const require = NodeModule.createRequire(new URL("../../apps/web/package.json", import.meta.url));
let playwright;
try {
  playwright = await import(require.resolve("playwright"));
} catch {
  playwright = await import(process.env.PLAYWRIGHT_MODULE ?? "playwright");
}
export const { chromium } = playwright.default ?? playwright;

export const BASE_URL = process.env.M1_BASE_URL ?? "https://ade.paddockai.dev";
export const OUT = process.env.M1_OUT ?? new URL("./out/", import.meta.url).pathname;
NodeFS.mkdirSync(OUT, { recursive: true });

/** A paired browser context: opens the one-time pairing URL, or reuses a saved storage state. */
export async function pairedContext(browser, { pairingUrl, storageState } = {}) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    ...(storageState ? { storageState } : {}),
  });
  const page = await context.newPage();
  page.on("console", (msg) => {
    if (msg.type() === "error") log(`[console] ${msg.text().slice(0, 300)}`);
  });
  if (pairingUrl) {
    await page.goto(pairingUrl, { waitUntil: "domcontentloaded" });
    await page
      .waitForURL((url) => !url.pathname.startsWith("/pair"), { timeout: 60_000 })
      .catch(() => {});
    // A new user's first run shows the onboarding page, then the empty state (no repository).
    const start = page.getByRole("button", { name: "Start", exact: true });
    if (
      await start.waitFor({ timeout: 15_000 }).then(
        () => true,
        () => false,
      )
    )
      await start.click();
    await page
      .getByRole("button", { name: /^(Toggle right panel|Add (workspace|project))$/ })
      .first()
      .waitFor({ timeout: 60_000 });
    await context.storageState({ path: `${OUT}/state.json` });
  } else {
    await page.goto(BASE_URL, { waitUntil: "domcontentloaded" });
  }
  return { context, page };
}

const lines = [];
export function log(line) {
  const stamped = `${new Date().toISOString()} ${line}`;
  lines.push(stamped);
  console.log(stamped);
}
export function saveLog(name) {
  NodeFS.writeFileSync(`${OUT}/${name}.log`, lines.join("\n") + "\n");
}
export async function shot(page, name) {
  await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: false }).catch(() => {});
}

export async function step(name, fn) {
  const t0 = Date.now();
  try {
    const value = await fn();
    log(`PASS ${name} (${Date.now() - t0} ms)`);
    return { name, ok: true, value };
  } catch (error) {
    log(`FAIL ${name}: ${error?.stack ?? error}`);
    return { name, ok: false, error: String(error?.message ?? error) };
  }
}
