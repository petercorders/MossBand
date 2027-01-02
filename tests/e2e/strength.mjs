// A resident grows stronger with the tokens its session has used, and begins again with a new conversation.
import assert from "node:assert/strict";
import { silentAudio } from "./forest-audio.mjs";
import { open } from "./harness.mjs";
import { countStrikes } from "./pace.mjs";
import { sessionForest } from "./session-residents.mjs";

const strength = (page, key) => page.locator(`.resident[data-desk="${key}"]`).getAttribute("data-strength");

export async function aResidentGrowsWithItsTokensAndGoesOnWorking() {
  const p = await open({ locale: "en-US", initPage: silentAudio, names: ["Oak Grove"] });
  const { page } = p;
  await page.evaluate(countStrikes);
  await page.getByRole("button", { name: "Forest settings" }).click();
  await page.getByRole("checkbox", { name: "Forest sounds" }).check();
  await page.keyboard.press("Escape");
  const width = () => page.locator('.resident[data-desk="w0"]').evaluate((button) => button.offsetWidth);
  await p.ok("nothing is known yet", () => strength(page, "w0"), "0");
  await p.ok("it is at work", () => page.evaluate(() => strikes.length >= 2), true, 20_000);
  const before = await width();
  // The forest asks soon after it comes to the front, so the test need not wait half a minute.
  const away = () => page.evaluate(async () => {
    const frame = () => new Promise((drawn) => requestAnimationFrame(() => requestAnimationFrame(drawn)));
    document.hasFocus = () => false;
    window.dispatchEvent(new Event("blur"));
    await frame();
    delete document.hasFocus;
    window.dispatchEvent(new Event("focus"));
  });
  await page.evaluate(() => { fake.tokens = { w0: 30_000_000 }; });
  await away();
  await p.ok("the number rises and the resident grows", () => strength(page, "w0"), "8", 10_000);
  await p.ok("so does what can be clicked", async () => await width() > before, true);
  const grown = await page.evaluate(() => strikes.length);
  await p.ok("it chops on", () => page.evaluate((grown) => strikes.length >= grown + 3, grown), true, 20_000);
  // Work that began again would put a strike out of the row of them.
  const gaps = await page.evaluate((grown) => strikes.slice(grown - 2).map((at, i, all) => (at - all[i - 1]) / 1000).slice(1), grown);
  assert.ok(gaps.every((gap) => gap > 1.6 && gap < 2), String(gaps));
  // An answer that does not name the session leaves what is known of it.
  await page.evaluate(() => { fake.tokens = {}; fake.tokenCalls = 0; });
  await away();
  await p.ok("it was asked again", () => page.evaluate(() => fake.tokenCalls > 0), true, 10_000);
  assert.equal(await strength(page, "w0"), "8");
}

export async function tokensAreAskedOneQuestionAtATime() {
  const p = await open({ ...sessionForest(1), controlledTime: true });
  const { page } = p;
  await p.ok("asked when the forest is seen", () => page.evaluate(() => fake.tokenCalls), 1);
  await page.evaluate(() => { gate("tokens"); });
  await page.clock.fastForward("00:31");
  await p.ok("asked again half a minute later", () => page.evaluate(() => fake.tokenCalls), 2);
  await page.clock.fastForward("02:00");
  assert.equal(await page.evaluate(() => fake.tokenCalls), 2);
}

export async function aNewConversationMakesTheResidentSmallAgain() {
  const p = await open({ ...sessionForest(2), reducedMotion: "reduce", controlledTime: true });
  const { page } = p;
  const both = () => Promise.all(["w0", "w0.1"].map((key) => strength(page, key)));
  await p.ok("nobody is strong yet", both, ["0", "0"]);
  await page.evaluate(() => localStorage.setItem("mossband-session-tokens", JSON.stringify({ w0: 3e7, "w0.1": 3e7 })));
  await page.reload({ waitUntil: "commit" });
  await p.ok("a restart keeps their strength", both, ["8", "8"]);
  // Nobody watches them move, so nothing is asked.
  assert.equal(await page.evaluate(() => fake.tokenCalls), 0);
  const again = async (button) => {
    await page.click("#robot-open");
    await p.has("w0.1");
    await page.keyboard.type("exit");
    await page.keyboard.press("Enter");
    await page.locator(button).click();
    await p.has(button === "#terminal-resume" ? "RESUMED w0.1" : "SESSION w0.1");
    await page.click("#terminal-close");
    await page.keyboard.press("Escape");
  };
  await page.locator('.resident[data-desk="w0.1"]').click();
  await page.evaluate(() => { fake.offers["w0.1"] = "ready"; });
  await again("#terminal-resume");
  await p.ok("resuming keeps it", both, ["8", "8"]);
  await page.locator('.resident[data-desk="w0.1"]').click();
  await again("#terminal-start");
  await p.ok("a new conversation begins small", both, ["8", "0"]);
}
