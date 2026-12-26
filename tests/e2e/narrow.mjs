import assert from "node:assert/strict";
import { fishingFixture, forestGeometry } from "./geometry.mjs";
import { open } from "./harness.mjs";

export async function narrowForestFocusSkipsSuppressedSign() {
  const p = await open({ names: ["First worktree", "Second worktree"], reducedMotion: "reduce",
    viewport: { width: 720, height: 560 } });
  const { page } = p;
  await page.locator(".worksite[data-desk=w0]").click();
  await page.click("#robot-open");
  const target = await page.evaluate(() => {
    const sign = document.querySelector(".worksite[data-desk=w0]");
    sign.dataset.signHidden = "";
    const toggle = sign.toggleAttribute;
    sign.toggleAttribute = function (name, force) {
      return toggle.call(this, name, name === "data-sign-hidden" ? true : force);
    };
    document.querySelector("#terminal-close").focus();
    assertNotVisible(sign);
    window.dispatchEvent(new KeyboardEvent("keydown", { code: "Digit1", metaKey: true, cancelable: true }));
    sign.toggleAttribute = toggle;
    return document.activeElement.id;

    function assertNotVisible(node) {
      if (getComputedStyle(node).visibility !== "hidden") throw new Error("Sign is still visible");
    }
  });
  assert.equal(target, "map");
}

function clearGeometry(result) {
  assert.deepEqual(result.pairs, []);
  assert.equal(result.bubble + result.attention + result.preview + result.edges, 0, JSON.stringify(result));
  assert.deepEqual(result.layout, []);
  assert.equal(result.listFloor || result.floorPanel, false);
  assert.deepEqual(result.undersized, []);
  assert.deepEqual(result.smallPrimary, []);
  assert.deepEqual(result.buttonEdges, []);
  assert.deepEqual(result.coveredButtons, []);
}

export async function fishingSigns() {
  const p = await open({ ...fishingFixture(16, "en-US", true), reducedMotion: "reduce" });
  const { page } = p;
  const settled = () => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  const sign = (id) => page.locator(`.worksite[data-desk=${id}]`);
  const selected = sign("w3");
  await p.wait(3, "permission", 62);
  await p.ok("a waiting resident is listed", async () => !!(await p.count()));
  await page.selectOption("#room-select", "w3");
  await p.ok("the waiting and current sign is visible", () => selected.isVisible());
  assert.match(await selected.locator(".desk-label").evaluate((node) => getComputedStyle(node, "::before").content), /Needs approval/);
  const fullName = await selected.locator(".desk-label > :last-child").textContent();
  assert.match(await selected.getAttribute("aria-label"), new RegExp(fullName));
  assert.match(await selected.locator(".desk-label").evaluate((node) => getComputedStyle(node, "::after").content), /…04-/);
  clearGeometry(await page.evaluate(forestGeometry));
  await selected.hover();
  const previewName = () => page.locator("#sign-preview").evaluate((node) => node.hidden ? null : node.textContent);
  await p.ok("hover shows the full name", previewName, fullName);
  await page.mouse.move(1, 1);
  await selected.focus();
  await p.ok("keyboard focus shows the full name", previewName, fullName);
  const another = page.locator(".worksite:visible:not([data-desk=w3])").first();
  await another.hover();
  await p.ok("hover shows its own full name while another sign has focus", previewName,
    await another.locator(".desk-label > :last-child").textContent());
  await page.mouse.move(1, 1);
  await p.ok("moving the pointer away restores the focused name", previewName, fullName);
  await page.keyboard.press("Enter");
  await page.click("#robot-open");
  await page.setViewportSize({ width: 720, height: 560 });
  await page.click("#large-text");
  await p.ok("selected label remains usable", async () => await selected.isVisible() && await page.locator("#robot-open").isVisible());
  clearGeometry(await page.evaluate(forestGeometry));

  const suppressed = await page.locator(".worksite[data-sign-hidden]:not([hidden])").first().getAttribute("data-desk");
  const name = await sign(suppressed).locator(".desk-label > :last-child").textContent();
  const search = page.locator("#search-worktrees");
  assert.match(await search.locator("#hidden-sign-count:visible").innerText(), /^[1-9]\d* hidden names?$/);
  const icon = await search.locator(":scope > :first-child").boundingBox();
  const count = await search.locator("#hidden-sign-count").boundingBox();
  assert(icon.x + icon.width < count.x, "the search icon and count have their own space");
  assert.match(await search.getAttribute("aria-label"), /hidden/i);
  await search.click();
  await page.fill("#search-query", name);
  await page.keyboard.press("Enter");
  await p.ok("search reveals the suppressed worktree", () => page.locator("#robot-title").textContent(), name);
  clearGeometry(await page.evaluate(forestGeometry));
  await page.keyboard.press("Escape");
  await p.ok("closing the bubble returns to its resident", () => page.evaluate(() => document.activeElement?.dataset.desk), suppressed);

  await page.click("#attention-toggle");
  assert.equal(await page.locator("#robot-bubble").isVisible(), false);
  await settled();
  clearGeometry(await page.evaluate(forestGeometry));

  const target = page.locator(".worksite:visible").first();
  const spot = await target.boundingBox();
  const spotName = await target.locator(".desk-label > :last-child").textContent();
  await page.mouse.click(spot.x + spot.width / 2, spot.y + spot.height / 2);
  await p.ok("a pointer click can choose a nameplate while the list is open", () => page.locator("#robot-title").textContent(), spotName);
  assert.equal(await page.locator("#attention-list").isVisible(), false);

  await page.click("#attention-toggle");
  await page.locator("[data-caller=w3]").click();
  await p.ok("the list reveals its own resident", () => page.locator("#robot-title").textContent(), await selected.locator(".desk-label > :last-child").textContent());
  await settled();
  clearGeometry(await page.evaluate(forestGeometry));
}
