import assert from "node:assert/strict";
import { sentences } from "../../src/text.ts";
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
  assert.equal(await page.locator("#nudge-resume").isVisible(), false);
  await page.locator("#nudge-hour").press("Enter");
  await page.locator("#nudge-resume:enabled").waitFor();
  assert.equal(await p.focus(), "nudge-resume");
  assert.equal(await page.locator("#nudge-hour").isVisible(), false);
  assert.equal(await page.locator("#nudge-today").isVisible(), false);
  await page.locator("#nudge-resume").press("Enter");
  await page.locator("#nudge-hour:enabled").waitFor();
  assert.equal(await p.focus(), "nudge-hour");
  assert.equal(await page.locator("#nudge-resume").isVisible(), false);
  await page.locator("#nudge-today").press("Enter");
  await page.locator("#nudge-resume:enabled").waitFor();
  assert.equal(await p.focus(), "nudge-resume");
  assert.deepEqual(await actions(), [
    { kind: "alerts", on: true }, { kind: "badge", on: false },
    { kind: "hour" }, { kind: "resume" }, { kind: "today" },
  ]);
  await page.clock.install();
  await page.evaluate(() => {
    fake.nudges.quietUntil = Math.floor(Date.now() / 1000) + 10;
    dispatchEvent(new FocusEvent("focus"));
  });
  await page.locator("#nudge-resume:enabled").waitFor();
  await page.clock.fastForward(11_000);
  await page.locator("#nudge-hour:enabled").waitFor();
  assert.equal(await p.focus(), "nudge-hour");
  assert.equal(await page.locator("#nudge-resume").isVisible(), false);
  await page.keyboard.press("Escape");
  await p.ok("returns to the settings opener", p.focus, "nudge-settings");
}

export async function notificationUnavailableAndUnreadable() {
  const p = await open({ locale: "en-US" });
  const { page } = p;
  const change = (value) => page.evaluate((authorization) => {
    fake.nudges.authorization = authorization;
    dispatchEvent(new FocusEvent("focus"));
  }, value);
  const done = () => page.locator('#nudge-dialog[aria-busy="false"]').waitFor();
  await settings(p);
  await page.evaluate(() => { fake.nudges.authorization = "unavailable"; });
  await page.locator("#nudge-alerts").press("Space");
  await done();
  assert.equal(await page.isChecked("#nudge-alerts"), false);
  assert.equal(await page.locator("#nudge-alerts").isDisabled(), true);
  assert.match(await page.locator("#nudge-status").textContent(), /cannot use macOS notifications/);
  await p.ok("focus moves off the disabled checkbox", p.focus, "nudge-badge");
  await page.click("#nudge-close");
  await page.click("#nudge-settings");
  await done();
  assert.equal(await page.isChecked("#nudge-alerts"), false);

  await change("undecided");
  await done();
  await page.evaluate(() => { fake.nudges.authorization = "allowed"; });
  await page.locator("#nudge-alerts").press("Space");
  await done();
  assert.equal(await page.isChecked("#nudge-alerts"), true);
  await change("unreadable");
  await done();
  assert.equal(await page.isChecked("#nudge-alerts"), true);
  assert.match(await page.locator("#nudge-status").textContent(), /Could not check macOS notification permission/);
  assert.equal(await page.locator("#nudge-retry").isVisible(), true);
}

// A record that a newer version wrote is not changed, so the switch goes back and says what helps.
export async function notificationSettingsOfANewerVersion() {
  const p = await open({ locale: "en-US" });
  const { page } = p;
  await settings(p);
  for (const [fault, said] of [["notificationsNewer", sentences.en.faults.notificationsNewer], ["storage", sentences.en.nudgeFailed]]) {
    await page.evaluate((fault) => { fake.nudgeFault = fault; }, fault);
    await page.click("#nudge-badge");
    await p.ok(fault, () => page.locator("#nudge-status").textContent(), said);
    assert.equal(await page.isChecked("#nudge-badge"), true);
    assert.equal(await page.locator("#nudge-badge").isDisabled(), false);
  }
}

export async function notificationSettingsSizes() {
  for (const locale of ["ko-KR", "en-US"]) {
    const p = await open({ locale });
    const { page } = p;
    await page.click("#large-text");
    assert.equal(await page.locator("html").evaluate((node) => getComputedStyle(node).fontSize), "20px");
    await page.click("#information");
    await page.mouse.move(0, 0);
    const styles = (id) => page.locator(id).evaluate((node) => {
      const css = getComputedStyle(node);
      return [css.backgroundColor, css.borderRadius, css.borderStyle, css.color];
    });
    const existing = await styles("#information-close");
    assert.deepEqual(await styles("#nudge-settings"), existing);
    await page.click("#nudge-settings");
    await page.locator("#nudge-badge:enabled").waitFor();
    await page.mouse.move(0, 0);
    for (const id of ["#nudge-hour", "#nudge-today", "#nudge-resume", "#nudge-close"]) {
      assert.deepEqual(await styles(id), existing, id);
    }
    assert.equal(await page.locator("#nudge-badge").evaluate((node) => getComputedStyle(node).accentColor), existing[3]);
    for (const state of ["normal", "paused", "unavailable"]) {
      await page.evaluate((state) => {
        fake.nudges.authorization = state === "unavailable" ? "unavailable" : "allowed";
        fake.nudges.alerts = state !== "unavailable";
        fake.nudges.quietUntil = state === "paused" ? Math.floor(Date.now() / 1000) + 3600 : 0;
        dispatchEvent(new FocusEvent("focus"));
      }, state);
      await page.locator('#nudge-dialog[aria-busy="false"]').waitFor();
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
        assert.deepEqual(problems, [], [state, locale, width, height].join(" "));
        await p.shot(`notifications-${state}-${locale}-${width}x${height}`);
      }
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
