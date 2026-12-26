// Adding a site: leaving it changes nothing, a refusal keeps what was typed, success leads to the new one.
import assert from "node:assert/strict";
import { open } from "./harness.mjs";

async function start() {
  const p = await open();
  const { page } = p;
  const asked = () => page.locator("#create-dialog").isVisible();
  const creates = () => page.evaluate(() => fake.creates);
  const rooms = () => page.locator("#room-select option").evaluateAll((all) => all.map((one) => one.value));
  return Object.assign(p, { asked, creates, rooms });
}

export async function createCancel() {
  const p = await start();
  const { page } = p;
  const before = await p.rooms();
  for (const how of ["button", "escape"]) {
    await page.focus("#add-desk");
    await page.keyboard.press("Enter");
    await p.ok("asked", p.asked);
    assert.equal(await p.focus(), "create-name");
    await page.keyboard.type("unused");
    if (how === "button") await page.click("#create-cancel");
    else await page.keyboard.press("Escape");
    await p.ok("closed", p.asked, false);
    assert.equal(await p.focus(), "add-desk", how);
  }
  assert.deepEqual(await p.creates(), []);
  assert.deepEqual(await p.rooms(), before);
  // The next question starts empty.
  await page.click("#add-desk");
  assert.equal(await page.inputValue("#create-name"), "");
}

export async function createRefused() {
  const p = await start();
  const { page } = p;
  await page.evaluate(() => { fake.createErrors = [{ code: "worktreeNotCreated", cause: { code: "gitFailed", detail: "fatal: a branch named 'b0' already exists" } }]; });
  await page.locator(".worksite[data-desk=w0]").click();
  await page.click("#robot-open");
  await page.click("#terminal-create");
  await p.ok("asked", p.asked);
  assert((await page.locator("#create-base").textContent()).startsWith("이끼"));
  await page.fill("#create-name", "b0");
  await page.click("#create-submit");
  await p.ok("told", () => page.locator("#create-error").textContent(),
    "워크트리를 만들지 못했습니다. 목록을 확인한 뒤 다시 시도해 주세요. Git이 작업을 끝내지 못했습니다. 자세히: fatal: a branch named 'b0' already exists");
  assert.equal(await p.asked(), true);
  assert.equal(await page.inputValue("#create-name"), "b0");
  await p.ok("can type again", p.focus, "create-name");
  await page.keyboard.press("Escape");
  await p.ok("closed", p.asked, false);
  assert.equal(await p.focus(), "terminal-create");
}

export async function createAccepted() {
  const p = await start();
  const { page } = p;
  const before = await p.rooms();
  await page.selectOption("#room-select", "w1");
  await page.locator(".worksite[data-desk=w1]").click();
  await page.click("#robot-open");
  await page.click("#terminal-create");
  await page.fill("#create-name", "fern");
  // Sent once however often it is asked while the answer is on its way.
  await page.evaluate(() => gate("create"));
  await page.click("#create-submit");
  for (const id of ["#create-submit", "#create-cancel", "#create-name"]) assert.equal(await page.locator(id).isDisabled(), true, id);
  await page.evaluate(() => fake.release.create());
  await p.ok("closed", p.asked, false);
  assert.deepEqual(await p.creates(), [{ worktreeId: "w1", name: "fern", expected: { branch: "b1", commit: "2".repeat(40) } }]);
  assert.equal(await page.locator("#terminal-panel").isVisible(), false);
  assert.equal(await page.locator("#room-select").inputValue(), "w12");
  assert.deepEqual(await p.rooms(), [...before.slice(0, 12), "w12"]);
  await p.ok("bubble", () => page.locator("#robot-title").textContent(), "fern");
  assert.equal(await p.focus(), "robot-open");
  // Nothing has started there, so no resident stands at a site yet.
  assert.equal(await page.locator(".resident[data-desk=w12]").count(), 0);
  assert.equal(await page.locator("#waiting-list [data-desk=w12]").count(), 1);
}

export async function createConfirmsChangedStart() {
  const p = await start();
  const { page } = p;
  await page.locator(".worksite[data-desk=w0]").click();
  await page.click("#robot-open");
  // The session panel was opened with an older branch than the one Git reports now.
  await page.evaluate(() => { fake.bases.w0 = { branch: "outside", commit: "a".repeat(40) }; });
  await page.click("#terminal-create");
  await p.ok("fresh starting point", () => page.locator("#create-base").getAttribute("title"), "a".repeat(40));
  assert.match(await page.locator("#create-base").textContent(), /outside/);
  await page.fill("#create-name", "fern");
  await page.evaluate(() => {
    fake.bases.w0 = { branch: "outside", commit: "b".repeat(40) };
    fake.createErrors.push({ code: "worktreeBaseChanged" });
  });
  await page.click("#create-submit");
  await p.ok("changed commit shown for confirmation", () => page.locator("#create-base").getAttribute("title"), "b".repeat(40));
  assert.equal(await page.inputValue("#create-name"), "fern");
  assert.equal((await p.creates()).length, 1);
  await page.click("#create-submit");
  await p.ok("closed", p.asked, false);
  assert.deepEqual((await p.creates()).map(({ expected }) => expected.commit), ["a".repeat(40), "b".repeat(40)]);
}

// Escape while the worktree is being made must not close the question: the reason of a refusal is
// written there.
export async function createEscape() {
  const p = await start();
  const { page } = p;
  await page.evaluate(() => { fake.createErrors = [{ code: "worktreeNotCreated", cause: { code: "gitFailed", detail: "fatal: a branch named 'b0' already exists" } }]; gate("create"); });
  await page.click("#add-desk");
  await page.fill("#create-name", "b0");
  await page.click("#create-submit");
  // The controls turn off and the browser moves the focus a moment later.
  await page.waitForFunction(() => document.querySelector("#create-submit").disabled && document.activeElement?.id !== "create-submit");
  await page.waitForTimeout(100);
  for (let press = 1; press <= 4; press++) await page.keyboard.press("Escape");
  await page.waitForTimeout(200);
  assert.equal(await p.asked(), true, "Escape while creating");
  await page.evaluate(() => fake.release.create());
  await p.ok("told", () => page.locator("#create-error").textContent(),
    "워크트리를 만들지 못했습니다. 목록을 확인한 뒤 다시 시도해 주세요. Git이 작업을 끝내지 못했습니다. 자세히: fatal: a branch named 'b0' already exists");
  assert.equal(await p.asked(), true);
}
