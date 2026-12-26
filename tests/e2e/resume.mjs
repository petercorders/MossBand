// An earlier conversation of a worktree goes on only when the user chooses it.
import assert from "node:assert/strict";
import { forest } from "./harness.mjs";

const again = "이전 대화 이어서";
const cost = "사용량이 들 수 있습니다.";
const stage = async (options) => {
  const p = await forest(options);
  const { page } = p;
  const status = () => page.locator("#terminal-status").textContent();
  // The buttons that can be pressed, by what they say.
  const choices = () => page.$$eval(".terminal-toolbar button:not([hidden])", (all) => all.map((one) => one.textContent));
  const started = () => page.evaluate(() => fake.starts.map((one) => [one.worktreeId, one.resume]));
  const says = (what) => p.ok(`status says ${what}`, async () => (await status()).includes(what));
  return Object.assign(p, { status, choices, started, says, offers: (all) => page.evaluate((all) => { fake.offers = all; }, all) });
};

export async function resumeChoice() {
  const p = await stage();
  const { page } = p;
  await p.offers({ w0: "ready" });
  await p.show(0);
  await p.ok("both", p.choices, [again, "새로 시작"]);
  await p.says(cost);
  // Nothing goes on by itself, and Enter where the focus lands reads nothing again.
  await page.waitForTimeout(500);
  assert.deepEqual(await p.started(), []);
  assert.equal(await p.focus(), "terminal-start");
  await p.shot("resume-choice");
  // A worktree without a conversation says nothing of one.
  await p.show(1);
  await p.ok("one", p.choices, ["Codex 시작"]);
  assert.equal(await p.status(), "이 워크트리에서 Codex를 시작할 수 있습니다.");
  await p.show(0);
  await p.ok("both again", p.choices, [again, "새로 시작"]);
  await page.click("#terminal-resume");
  await p.has("RESUMED w0");
  await p.ok("none while it runs", p.choices, []);
  await p.type("goes on");
  // It ends: the same choice, and this time a new one.
  await p.type("one more");
  await page.keyboard.type("exit");
  await page.keyboard.press("Enter");
  await p.ok("both after the end", p.choices, [again, "새로 시작"]);
  await p.says("Codex 프로세스가 종료되었습니다.");
  await p.says(cost);
  await page.click("#terminal-start");
  await p.has("SESSION w0");
  assert.deepEqual(await p.started(), [["w0", true], ["w0", false]]);
}

export async function resumeAfterTheAppWasKilled() {
  const p = await stage();
  const { page } = p;
  const word = "앱이 갑자기 종료된 적이 있어 저장된 대화가 마지막 대화가 아닐 수 있습니다.";
  await p.offers({ w0: "interrupted", w1: "ready" });
  await p.show(0);
  await p.ok("both", p.choices, [again, "새로 시작"]);
  await p.says(word);
  await p.says(cost);
  assert.ok(!(await p.status()).includes("저장하지 못했습니다"), await p.status());
  // Nothing goes on by itself, and the focus is not on the older conversation.
  await page.waitForTimeout(500);
  assert.deepEqual(await p.started(), []);
  assert.equal(await p.focus(), "terminal-start");
  await p.shot("resume-interrupted");
  // One that is certain says nothing of it.
  await p.show(1);
  await p.ok("both of another", p.choices, [again, "새로 시작"]);
  assert.ok(!(await p.status()).includes(word), await p.status());
  await p.show(0);
  await p.ok("both again", p.choices, [again, "새로 시작"]);
  await page.click("#terminal-resume");
  await p.has("RESUMED w0");
  await p.type("goes on");
  // It said nothing before it ended, so the word stays.
  await page.keyboard.type("exit");
  await page.keyboard.press("Enter");
  await p.ok("both after the end", p.choices, [again, "새로 시작"]);
  await p.says("Codex 프로세스가 종료되었습니다.");
  await p.says(word);
  await page.click("#terminal-start");
  await p.has("SESSION w0");
  assert.deepEqual(await p.started(), [["w0", true], ["w0", false]]);
}

export async function resumeUnsure() {
  const p = await stage();
  await p.offers({ w0: "unsure" });
  await p.show(0);
  await p.ok("only a new one", p.choices, ["새로 시작"]);
  assert.equal(await p.status(), "이전 대화가 이 워크트리의 것인지 확인할 수 없어 이어가지 않습니다. 새로 시작할 수 있습니다.");
  await p.shot("resume-unsure");
  // The question fails: a new one can start all the same.
  await p.page.evaluate(() => { fake.offerFails = true; fake.offers = { w1: "ready" }; });
  await p.show(1);
  await p.ok("start is there", p.choices, ["Codex 시작"]);
}

export async function resumeWhenConversationWasNotSaved() {
  const p = await stage();
  await p.offers({ w0: "unwritten" });
  await p.show(0);
  await p.ok("only a new conversation while writing fails", p.choices, ["새로 시작"]);
  await p.says("최신 대화 ID를 저장하지 못했습니다");
  await p.offers({ w0: "ready" });
  await p.show(1);
  await p.show(0);
  await p.ok("the latest conversation is offered after a retry", p.choices, [again, "새로 시작"]);
}

export async function resumeWithTheRecordOfANewerVersion() {
  const p = await stage();
  await p.offers({ w0: "newer" });
  await p.show(0);
  await p.ok("only a new conversation", p.choices, ["새로 시작"]);
  await p.says("conversations.json은 더 새로운 버전의 Mossband가 저장했으므로");
  await p.page.click("#terminal-start");
  await p.has("SESSION w0");
}

export async function resumeWaitsForTheFinalHook() {
  const p = await stage();
  await p.offers({ w0: "checking", w1: "none" });
  await p.show(0);
  await p.says("마지막 대화 기록을 확인하는 중");
  assert.deepEqual(await p.choices(), []);
  await p.show(1);
  await p.ok("another worktree can start", p.choices, ["Codex 시작"]);
  await p.offers({ w0: ["checking", "ready"] });
  await p.show(0);
  await p.ok("resume after checking", p.choices, [again, "새로 시작"]);
  assert.deepEqual(await p.started(), []);
}

export async function resumeTwice() {
  const p = await stage();
  const { page } = p;
  await p.offers({ w0: "ready" });
  await p.show(0);
  await p.ok("both", p.choices, [again, "새로 시작"]);
  await page.evaluate(() => gate("start w0"));
  await page.evaluate(() => {
    for (const id of ["terminal-resume", "terminal-resume", "terminal-start"]) document.getElementById(id).click();
  });
  await p.says("Codex 시작 중…");
  await page.evaluate(() => { fake.release["start w0"](); document.getElementById("terminal-resume").click(); });
  await p.has("RESUMED w0");
  assert.deepEqual(await p.started(), [["w0", true]]);
  assert.equal(await page.evaluate(() => fake.log.filter((one) => one === "terminal_start").length), 1);
}

export async function resumeWhileWorktreeIsMissing() {
  const p = await stage();
  const { page } = p;
  await p.offers({ w0: "ready" });
  await p.show(0);
  await p.ok("both", p.choices, [again, "새로 시작"]);
  await page.evaluate(() => gate("start w0"));
  await page.click("#terminal-resume");
  await p.ok("Codex started", p.started, [["w0", true]]);
  await page.evaluate(() => { fake.problem = { code: "repositoryMissing" }; });
  await page.click("#refresh");
  const listed = () => page.locator("#room-select option[value=w0]").count();
  await p.ok("worktree missing", listed, 0);
  const snapshots = await page.evaluate(() => fake.snapshots);
  await page.evaluate(() => fake.release["start w0"]());
  await p.ok("new snapshot after start", () => page.evaluate((before) => fake.snapshots > before, snapshots));
  assert.equal(await page.evaluate(() => fake.reads.some(({ worktreeId }) => worktreeId === "w0")), false);
  assert.equal(await page.locator("#terminal-files").isVisible(), false);
  await page.evaluate(() => { fake.problem = null; });
  await page.click("#refresh");
  await p.ok("worktree returned", listed, 1);
  await p.has("RESUMED w0");
  assert.deepEqual(await p.started(), [["w0", true]]);
}

export async function resumeOfferRecoversBetweenSnapshots() {
  const p = await stage();
  const { page } = p;
  await p.offers({ w0: "ready" });
  await page.evaluate(() => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = (cmd, args) => {
      if (cmd === "conversation_offer" && args.worktreeId === "w0" && !window.offerRefused) {
        window.offerRefused = true;
        return Promise.reject({ code: "worktreeChanged" });
      }
      return invoke(cmd, args);
    };
  });
  await p.show(0);
  await p.ok("the path changed during the offer", () => page.evaluate(() => window.offerRefused));
  await page.click("#refresh");
  await p.ok("the same worktree offers its conversation again", p.choices, [again, "새로 시작"]);
}

export async function resumeFails() {
  const p = await stage();
  const { page } = p;
  await p.offers({ w0: "ready" });
  await page.evaluate(() => { fake.failsToResume = true; });
  await p.show(0);
  await page.click("#terminal-resume");
  await p.says("이전 대화를 열지 못했습니다.");
  await p.has("Error: no rollout found");
  await p.ok("a new one is offered", async () => (await p.choices()).includes("새로 시작"));
  await page.waitForTimeout(500);
  assert.deepEqual(await p.started(), [["w0", true]], "something started by itself");
  await p.shot("resume-failed");
  // The reason is still there for a panel that is opened again.
  await page.click("#terminal-close");
  await page.click("#robot-open");
  await p.says("이전 대화를 열지 못했습니다.");
  await page.click("#terminal-start");
  await p.has("SESSION w0");
  // Refused before anything is started, as when another Codex has it.
  await p.offers({ w1: "ready" });
  await page.evaluate(() => { fake.startErrors.push({ code: "conversationInUse" }); });
  await p.show(1);
  await page.click("#terminal-resume");
  await p.says("다른 곳의 Codex가 쓰고 있습니다.");
  await p.ok("both", p.choices, [again, "새로 시작"]);
  // It became uncertain between the offer and the press.
  await p.offers({ w1: "unsure" });
  await page.click("#terminal-resume");
  await p.says("확인할 수 없어 이어가지 않습니다.");
  await p.ok("only a new one", p.choices, ["새로 시작"]);
  assert.equal((await p.started()).length, 2);
}

export async function resumeLateOffer() {
  const p = await stage();
  const { page } = p;
  await p.offers({ w0: "ready", w1: "none" });
  await page.evaluate(() => gate("offer w0 1"));
  await p.show(0);
  await p.ok("asked", () => page.evaluate(() => fake.asked), ["w0"]);
  assert.deepEqual(await p.choices(), []);
  await p.show(1);
  await p.ok("one", p.choices, ["Codex 시작"]);
  // The answer about the first worktree comes while the second is shown.
  await page.evaluate(() => fake.release["offer w0 1"]());
  await page.waitForTimeout(300);
  assert.deepEqual(await p.choices(), ["Codex 시작"]);
  await page.click("#terminal-start");
  await p.has("SESSION w1");
  // Asked twice about one worktree: the first answer comes after the second and is old by then.
  await page.evaluate(() => {
    fake.sessions.w0 = { id: 50, state: "exited", queue: [], input: "" };
    fake.offers.w0 = ["ready", "unsure"];
    fake.asked = [];
    gate("offer w0 1");
  });
  await p.show(0);
  // Once for the panel that is opened, once when the output has been read to its end.
  await p.ok("asked again", () => page.evaluate(() => fake.asked), ["w0", "w0"]);
  await page.waitForTimeout(300);
  assert.deepEqual(await p.choices(), [], "one question is still open");
  await page.evaluate(() => fake.release["offer w0 1"]());
  await p.ok("the last answer", p.choices, ["새로 시작"]);
  await page.waitForTimeout(300);
  assert.deepEqual(await p.choices(), ["새로 시작"]);
}

export async function resumeEnglish() {
  const p = await stage();
  const { page } = p;
  await p.offers({ w0: "ready" });
  await p.show(0);
  await p.ok("Korean", p.choices, [again, "새로 시작"]);
  await page.evaluate(() => chooseLanguage("en"));
  await p.ok("English", p.choices, ["Resume conversation", "Start new"]);
  await p.says("Resuming may use more of your Codex plan");
  await p.offers({ w0: "interrupted" });
  await p.show(1);
  await p.show(0);
  await p.says("Mossband quit unexpectedly");
  // Everything is still inside the panel when it is narrow.
  for (const [width, height] of [[1280, 840], [900, 700], [720, 720]]) {
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(200);
    const out = await page.evaluate(() => {
      const box = document.querySelector("#terminal-panel").getBoundingClientRect();
      return ["terminal-resume", "terminal-start", "terminal-status"].filter((id) => {
        const one = document.getElementById(id).getBoundingClientRect();
        return !one.width || one.left < box.left || one.right > box.right + .5 || one.bottom > box.bottom;
      });
    });
    assert.deepEqual(out, [], `${width}`);
    await p.shot(`resume-en-${width}`);
  }
}
