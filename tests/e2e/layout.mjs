// The session panel beside or below the forest, at the narrow and medium widths.
import assert from "node:assert/strict";
import { open } from "./harness.mjs";

const box = (p, selector) => p.page.locator(selector).evaluate((node) => node.getBoundingClientRect().toJSON());
const near = (a, b) => Math.abs(a - b) < 1;
const lastSize = (p) => p.page.evaluate(() => fake.resizes.filter((one) => one.worktreeId === "w0").at(-1));

async function start() {
  const p = await open({ reducedMotion: "reduce" });
  const { page } = p;
  await page.locator(".worksite[data-desk=w0]").click();
  await page.click("#robot-open");
  await p.ok("sized", async () => !!(await lastSize(p)));
  return p;
}

// The canvas is as large as the room it is given.
const canvasFits = (p) => p.ok("canvas", () => p.page.locator("#floor").evaluate((node) =>
  [node.width - node.clientWidth, node.height - node.clientHeight]), [0, 0]);

async function side(p) {
  const [office, panel] = [await box(p, ".office"), await box(p, "#terminal-panel")];
  return near(office.right, panel.left);
}

async function stacked(p, width, height) {
  const [office, panel] = [await box(p, ".office"), await box(p, "#terminal-panel")];
  return near(office.bottom, panel.top) && near(panel.width, width) && near(panel.bottom, height);
}

export async function layoutWidths() {
  const p = await start();
  const { page } = p;
  await p.ok("beside", () => side(p));
  const desktop = await lastSize(p);

  await page.setViewportSize({ width: 720, height: 560 });
  await p.ok("below", () => stacked(p, 720, 560));
  await p.ok("wider terminal", async () => (await lastSize(p)).cols > desktop.cols);
  await canvasFits(p);
  const compact = await lastSize(p);
  const [floor, screen] = [await box(p, "#floor"), await box(p, "#terminal-output")];
  assert(floor.height >= 120 && screen.height >= 125 && compact.rows >= 8, JSON.stringify({ floor: floor.height, screen: screen.height, compact }));
  assert.equal(await page.locator(".tip").isVisible(), false);

  await page.setViewportSize({ width: 905, height: 680 });
  await p.ok("beside again", () => side(p));
  await p.ok("narrower terminal", async () => (await lastSize(p)).cols < compact.cols);
  await canvasFits(p);
  assert((await box(p, "#terminal-output")).width > 350);
  assert.equal(await page.locator(".tip").isVisible(), false);
  // Closing gives the forest its room back.
  const narrow = (await box(p, "#floor")).width;
  await page.click("#terminal-close");
  await p.ok("forest grows", async () => (await box(p, "#floor")).width > narrow + 100);
  await canvasFits(p);
}

// The card's tail points at whoever it is about and the card does not cover them, whether the
// card sits beside them in the strip above the panel or over them in the wide window.
export async function layoutBubble() {
  const p = await start();
  const { page } = p;
  const anchored = () => page.evaluate(() => {
    const card = document.querySelector("#robot-bubble");
    const target = document.querySelector(".worksite[aria-expanded=true]")?.getBoundingClientRect();
    if (card.hidden || !target) return null;
    const bounds = card.getBoundingClientRect();
    const side = card.dataset.side === "left" || card.dataset.side === "right";
    const offset = side
      ? bounds.top + parseFloat(card.style.getPropertyValue("--tail-y")) - (target.top + target.height / 2)
      : bounds.left + parseFloat(card.style.getPropertyValue("--tail-x")) - (target.left + target.width / 2);
    const covers = bounds.right > target.left && bounds.left < target.right && bounds.bottom > target.top && bounds.top < target.bottom;
    // Beside, the tail aims between the top of the name and its bottom.
    return { side, aimed: Math.abs(offset) < 1, covers };
  });
  await p.ok("over, in the wide window", anchored, { side: false, aimed: true, covers: false });
  await page.setViewportSize({ width: 720, height: 560 });
  await p.ok("below", () => stacked(p, 720, 560));
  await p.ok("beside, in the strip", anchored, { side: true, aimed: true, covers: false });
}

export async function layoutNotice() {
  const p = await start();
  const { page } = p;
  await page.setViewportSize({ width: 720, height: 560 });
  await page.evaluate(() => { fake.warnings = [{ project: "숲", worktree: "외부", fault: { code: "worktreeChanged" } }]; });
  await page.click("#refresh");
  await p.ok("warned", () => page.locator("#notice").isVisible());
  await p.ok("below", () => stacked(p, 720, 560));
  await p.ok("the notice stays under the site's name", async () =>
    (await box(p, ".worksite[data-desk=w0]")).bottom <= (await box(p, "#notice")).top);
  assert((await box(p, "#notice")).bottom <= (await box(p, "#terminal-panel")).top);
  assert((await box(p, "#add-desk")).width > 72);
}

// Larger text gives the bar below the forest a second row, and the residents before their start have a row above it.
export async function layoutNoticeAboveBar() {
  for (const states of [["running", "running"], ["idle", "idle"]]) {
    const p = await open({ reducedMotion: "reduce", names: ["숲", "이끼"], states });
    const { page } = p;
    await page.evaluate(() => { fake.warnings = [{ fault: { code: "projectsNewer" } }]; });
    await page.click("#refresh");
    await p.ok("warned", () => page.locator("#notice").isVisible());
    const below = states[0] === "idle" ? "#waiting" : ".floor-footer";
    for (const text of ["normal", "large"]) {
      if (text === "large") await page.click("#large-text");
      for (const [width, height] of [[1280, 840], [720, 560]]) {
        await page.setViewportSize({ width, height });
        await p.ok(`${text} ${width} ${below}`, async () => {
          const room = (await box(p, below)).top - (await box(p, "#notice")).bottom;
          return room >= 0 && room < 12;
        });
      }
    }
    await page.close();
  }
}

// A seated resident opens their session in the narrow window too.
export async function layoutSeated() {
  const p = await open({ reducedMotion: "reduce", viewport: { width: 720, height: 560 } });
  const { page } = p;
  await page.evaluate(() => { fake.attach = null; fake.sessions.w0 = { id: 20, state: "exited", queue: ["PTY w0"], input: "" }; });
  await page.click("#refresh");
  await p.ok("sits", () => page.locator(".resident[data-desk=w0]").getAttribute("data-log-seat"), "");
  await page.locator(".resident[data-desk=w0]").click();
  await page.click("#robot-open");
  await p.ok("own output", async () => (await page.locator("#terminal-output").textContent()).includes("PTY w0"));
  await p.ok("below", () => stacked(p, 720, 560));
}

// The waiting residents' button and list never share a place with the bubble.
export async function layoutCallers() {
  for (const [width, height] of [[720, 560], [840, 600]]) for (const panel of [false, true]) for (const desk of [0, 3]) {
    const p = await open({ reducedMotion: "reduce", viewport: { width, height } });
    const { page } = p;
    const where = `${width} panel ${panel} desk ${desk}`;
    const resident = page.locator(`.worksite[data-desk=w${desk}]`);
    for (let i = 0; i < 6; i++) await p.wait(i, "permission", 60 - i);
    await p.ok("count", async () => !!(await p.count()));
    await resident.click();
    if (panel) await page.click("#robot-open");
    await p.ok(`${where} button`, () => page.evaluate(() => {
      const [a, b] = ["#robot-bubble", "#attention-toggle"].map((one) => document.querySelector(one).getBoundingClientRect());
      return a.width && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
    }), false);
    const listed = () => page.locator("#attention-list").isVisible();
    const bubble = () => page.locator("#robot-bubble").isVisible();
    await page.click("#attention-toggle");
    assert.deepEqual([await listed(), await bubble(), await p.focus()], [true, false, "attention-toggle"], where);
    // The list closes when the focus leaves it for another control.
    await page.keyboard.press("Shift+Tab");
    assert.deepEqual([await listed(), await page.evaluate(() => document.activeElement.closest(".attention"))], [false, null], where);
    await page.click("#attention-toggle");
    // Tabbing on to a resident and choosing them shows their bubble, not the list.
    await resident.focus();
    await page.keyboard.press("Enter");
    await p.ok(`${where} chosen`, async () => [await listed(), await bubble(), await p.focus()], [false, true, "robot-open"]);
    await page.context().close();
  }
}
