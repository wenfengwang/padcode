import { chromium, pairedContext, shot, log } from "./browser.mjs";
const browser = await chromium.launch();
const { page } = await pairedContext(browser, { pairingUrl: process.env.M1_PAIRING_URL });
await page.waitForTimeout(8000);
log(`url ${page.url()}`);
await shot(page, "explore-1");
const text = await page.evaluate(() => document.body.innerText.slice(0, 3000));
console.log(text);
const buttons = await page.$$eval("button,[role=button],a", (els) =>
  els
    .slice(0, 80)
    .map(
      (e) =>
        `${e.tagName} aria=${e.getAttribute("aria-label")} text=${(e.innerText || "").trim().slice(0, 40)} testid=${e.getAttribute("data-testid")}`,
    ),
);
console.log(buttons.join("\n"));
await browser.close();
