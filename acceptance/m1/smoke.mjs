import { chromium, pairedContext, shot, log } from "./browser.mjs";
const browser = await chromium.launch();
const { page } = await pairedContext(browser, { pairingUrl: process.env.M1_PAIRING_URL });
await page.waitForTimeout(5000);
const composer = page.locator('[contenteditable="true"]').first();
await composer.click();
await composer.pressSequentially(
  "Run the shell command `ls -la` in the repo and tell me in one sentence how many files there are.",
);
await page.getByRole("button", { name: "Submit message" }).click();
const t0 = Date.now();
for (let i = 0; i < 40; i++) {
  await page.waitForTimeout(3000);
  const text = await page.evaluate(
    () => document.querySelector("main")?.innerText ?? document.body.innerText,
  );
  log(
    `t+${Math.round((Date.now() - t0) / 1000)}s url=${page.url()} :: ${text.replace(/\s+/g, " ").slice(0, 400)}`,
  );
  await shot(page, `smoke-${String(i).padStart(2, "0")}`);
  if (/files/i.test(text) && !(await page.getByRole("button", { name: /stop/i }).count())) break;
}
await browser.close();
