// Owner-decision UI checks: branding, Paddock permission modes, no plan-mode or feedback entry.
import { BASE_URL, OUT, chromium, pairedContext, shot } from "./browser.mjs";
const REPO = process.env.M1_REPO_FOLDER ?? "Hello-World";
const browser = await chromium.launch();
const { page } = await pairedContext(browser, { storageState: `${OUT}/state.json` });
await page.goto(BASE_URL, { waitUntil: "domcontentloaded" });
await page
  .getByRole("button", { name: `New thread in ${REPO}`, exact: true })
  .first()
  .waitFor({ timeout: 60000 });
const out = { title: await page.title() };
out.brandText = (await page.locator("body").innerText()).includes("Paddock Code");
out.t3CodeVisible = (await page.locator("body").innerText()).includes("T3 Code");
const perm = page.getByRole("button", { name: /^Permissions:/ }).first();
out.permissionTrigger = await perm.getAttribute("aria-label");
await perm.click();
await page.waitForTimeout(800);
out.permissionOptions = (
  await page
    .getByRole("menuitemradio")
    .allInnerTexts()
    .catch(() => [])
).map((t) => t.replace(/\s+/g, " "));
if (!out.permissionOptions.length)
  out.permissionOptions = (await page.getByRole("option").allInnerTexts()).map((t) =>
    t.replace(/\s+/g, " "),
  );
await shot(page, "ui-permissions");
await page.keyboard.press("Escape");
await page
  .getByRole("button", { name: "More composer controls" })
  .first()
  .click()
  .catch(() => {});
await page.waitForTimeout(800);
const menu = (
  await page
    .locator('[role="menu"]')
    .allInnerTexts()
    .catch(() => [])
)
  .join(" | ")
  .replace(/\s+/g, " ");
out.moreControlsMenu = menu.slice(0, 600);
out.planEntry = /plan mode|\bPlan\b/i.test(menu);
out.feedbackEntry = /feedback/i.test(menu);
await shot(page, "ui-more-controls");
console.log(JSON.stringify(out, null, 2));
await browser.close();
