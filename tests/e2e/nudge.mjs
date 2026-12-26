import assert from "node:assert/strict";
import { open } from "./harness.mjs";

const dimensions = [[720, 560], [840, 600], [1280, 840], [1728, 1117]];

async function settings(p) {
  await p.page.click("#information");
  await p.page.click("#nudge-settings");
  await p.page.locator("#nudge-badge:enabled").waitFor();
}

export async function notificationPreferences() {
  const p = await open({ locale: "en-US" });
  const { page } = p;
  const actions = () => page.evaluate(() => fake.nudgeActions);
  await settings(p);
  assert.equal(await page.isChecked("#nudge-badge"), true);
  assert.equal(await page.isChecked("#nudge-alerts"), false);
  assert.deepEqual(await actions(), []);
  await page.evaluate(() => { fake.nudges.authorization = "denied"; gate("nudgeSettings"); });
  await page.click("#nudge-alerts");
  assert.equal(await page.locator("#nudge-alerts").isDisabled(), true);
  await page.click("#nudge-close");
  await page.evaluate(() => fake.release.nudgeSettings());
  await page.click("#nudge-settings");
  await p.ok("denied permission explains System Settings", async () =>
    (await page.locator("#nudge-status").textContent()).includes("System Settings"));
  assert.deepEqual(await actions(), [{ kind: "alerts", on: true }]);
  await page.click("#nudge-badge");
  await page.click("#nudge-hour");
  await page.locator("#nudge-resume").waitFor();
  await page.click("#nudge-today");
  await page.click("#nudge-resume");
  await page.locator("#nudge-resume").waitFor({ state: "hidden" });
  assert.deepEqual(await actions(), [
    { kind: "alerts", on: true }, { kind: "badge", on: false },
    { kind: "hour" }, { kind: "today" }, { kind: "resume" },
  ]);
  await page.keyboard.press("Escape");
  await p.ok("returns to the settings opener", p.focus, "nudge-settings");
}

export async function notificationSettingsSizes() {
  for (const locale of ["ko-KR", "en-US"]) {
    const p = await open({ locale });
    const { page } = p;
    await page.click("#large-text");
    assert.equal(await page.locator("html").evaluate((node) => getComputedStyle(node).fontSize), "20px");
    await page.evaluate(() => { fake.nudges.authorization = "denied"; fake.nudges.muted = true; });
    await settings(p);
    for (const [width, height] of dimensions) {
      await page.setViewportSize({ width, height });
      const problems = await page.locator("#nudge-dialog").evaluate((dialog) => {
        const bounds = dialog.getBoundingClientRect();
        const bad = [];
        if (bounds.left < 0 || bounds.right > innerWidth || bounds.top < 0 || bounds.bottom > innerHeight ||
            dialog.scrollWidth > dialog.clientWidth + 1 || dialog.scrollHeight > dialog.clientHeight + 1) bad.push("dialog");
        for (const node of dialog.querySelectorAll("button:not([hidden]), label")) {
          const rect = node.getBoundingClientRect();
          const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
          if (!node.contains(hit) || rect.height < 28 || rect.left < bounds.left || rect.right > bounds.right ||
              node.scrollWidth > node.clientWidth + 1) bad.push(node.textContent);
        }
        return bad;
      });
      assert.deepEqual(problems, [], [locale, width, height].join(" "));
      await p.shot(`notifications-${locale}-${width}x${height}`);
    }
  }
}

export async function notificationClickRechecksAndOnlySelects() {
  const p = await open();
  const { page } = p;
  const title = () => page.locator("#robot-title").textContent();
  await p.wait(1, "question", 45);
  await p.ok("one waiter", p.count, "확인 필요 1");
  await page.evaluate(() => clickNudge({ id: "w1", number: fake.waits[1][3] }));
  await p.ok("selected resident", title, "물레");
  assert.equal(await page.locator("#terminal-panel").isVisible(), false);
  await page.click("#robot-lower");
  assert.equal(await page.evaluate(() => fake.nudgeLowered[0].number), 1);
  await page.locator("#refresh").focus();
  const old = await page.evaluate(() => {
    gate("snapshot");
    const number = fake.waits[1][3];
    clickNudge({ id: "w1", number });
    return number;
  });
  await p.wait(1, "question");
  await page.evaluate(() => fake.release.snapshot());
  // Either route moves focus away from Refresh. Assert the selected state after it settles.
  await page.waitForFunction(() => document.activeElement?.id !== "refresh");
  assert.equal(await page.locator("#robot-bubble").isVisible(), false);
  // The backend has already seen the target disappear.
  await page.evaluate(() => clickNudge(null));
  assert.equal(await page.locator("#terminal-panel").isVisible(), false);
  assert.notEqual(await page.evaluate(() => fake.waits[1][3]), old);
  await page.click("#information");
  await page.evaluate(() => clickNudge({ id: "w1", number: fake.waits[1][3] }));
  assert.equal(await page.locator("#robot-bubble").isVisible(), false);
  await page.click("#information-close");
  await p.ok("the click is handled once the forest is in view", () => page.locator("#robot-bubble").isVisible());
}
