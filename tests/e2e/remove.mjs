// Removing a finished worktree: what is said first, what keeps it, and what is left afterwards.
import assert from "node:assert/strict";
import { sentences } from "../../src/text.ts";
import { forest, open } from "./harness.mjs";

const ko = sentences.ko;
const commit = "abcdef012345";

function helped(p) {
  const { page } = p;
  p.text = (selector) => page.locator(selector).innerText();
  p.visible = (selector) => page.locator(selector).isVisible();
  p.removes = () => page.evaluate(() => fake.removes);
  p.reasons = () => page.$$eval("#remove-reasons li", (all) => all.map((one) => one.textContent));
  p.finds = (id, found) => page.evaluate(([id, found]) => { fake.removals[id] = found; }, [id, found]);
  p.off = () => page.locator("#remove-agree").isDisabled();
  p.checked = () => p.ok("looked", () => p.text("#remove-status").then((text) => text === ko.removeChecking), false);
  // The question about a worktree, asked in the panel of its session.
  p.ask = async (i) => {
    await p.show(i);
    await page.click("#terminal-remove");
    await p.ok("asked", () => p.visible("#remove-dialog"));
  };
  return p;
}
const start = async (options) => helped(await forest({ reducedMotion: "reduce", ...options }));

export async function removeWithKeyboard() {
  const p = await start();
  const { page } = p;
  // The folder with the repository in it is no worktree to clear away.
  await p.show(0);
  await p.ok("the panel", () => p.visible("#terminal-files"));
  assert.equal(await p.visible("#terminal-remove"), false);
  await p.show(3);
  await p.ok("offered", () => p.visible("#terminal-remove"));
  assert.equal(await page.getAttribute("#terminal-remove", "aria-label"), ko.removeOpen);
  await page.focus("#terminal-files");
  await page.keyboard.press("Tab");
  assert.equal(await p.focus(), "terminal-remove");
  await page.keyboard.press("Enter");
  await p.ok("the harmless answer first", p.focus, "remove-stay");
  await p.checked();
  assert.equal(await p.text("#remove-target"), "고사리\n/x/3\n숲 · b3");
  assert.equal(await p.text("#remove-text"), `${ko.removeGoes}\n${ko.removeStays("b3", commit)}`);
  assert.equal(await p.visible("#remove-ignored"), false);
  assert.equal(await p.page.locator("#remove-commits").isVisible(), false);
  assert.equal(await p.visible("#remove-again"), false);
  await p.shot("remove-question");
  // Neither Enter by itself nor Escape removes anything, and the place is kept.
  await page.keyboard.press("Enter");
  await p.ok("given up", p.focus, "terminal-remove");
  await page.keyboard.press("Enter");
  await p.ok("asked again", p.focus, "remove-stay");
  await page.keyboard.press("Escape");
  await p.ok("given up again", p.focus, "terminal-remove");
  assert.deepEqual(await p.removes(), []);

  await page.keyboard.press("Enter");
  await p.ok("asked", p.focus, "remove-stay");
  await p.ok("ready", p.off, false);
  await page.evaluate(() => { gate("remove"); fake.fresh = []; });
  await page.keyboard.press("Shift+Tab");
  assert.equal(await p.focus(), "remove-agree");
  await page.keyboard.press("Enter");
  await p.ok("under way", () => p.text("#remove-status"), ko.removing);
  // The browser takes the focus from a button that is off a moment later.
  await page.waitForFunction(() => document.activeElement?.id !== "remove-agree");
  await page.waitForTimeout(100);
  for (let press = 1; press <= 4; press++) await page.keyboard.press("Escape");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(200);
  assert.equal(await p.visible("#remove-dialog"), true);
  await page.evaluate(() => fake.release["remove"]());
  await p.ok("closed", () => p.visible("#remove-dialog"), false);
  assert.deepEqual(await p.removes(), [["w3", "s1"]]);
  assert.equal(await p.visible("#terminal-panel"), false);
  // On at the next place, like after every resident who leaves.
  await p.ok("the next one", () => page.evaluate(() => document.activeElement.dataset.desk), "w4");
  assert.equal(await page.locator("#room-select").inputValue(), "w4");
  assert.equal(await page.locator("#room-select option[value=w3]").count(), 0);
  assert.equal(await p.text("#notice-text"), ko.removedToTrash("고사리"));
  await p.ok("Git was asked", () => page.evaluate(() => fake.fresh.includes(true)));
  await p.shot("remove-done");
}

export async function removeIsKept() {
  const p = await start();
  const { page } = p;
  const names = "a.txt, b.txt";
  await p.finds("w2", { ignored: [".env"], blocks: [
    { code: "worktreeSession" },
    { code: "worktreeDrafts", value: "1", detail: "memo.md" },
    { code: "worktreeUnpushed", value: "3" },
    { code: "worktreeUntracked", value: "2", detail: names },
    { code: "worktreeNested", value: "/x/2/build/inner" },
    { code: "worktreeUnchecked", cause: { code: "gitListTooLarge" } },
  ] });
  await p.ask(2);
  await p.ok("said", () => p.text("#remove-status"), ko.removeBlocked);
  assert.deepEqual(await p.reasons(), [
    ko.faults.worktreeSession("1"),
    `${ko.faults.worktreeDrafts("1")} ${ko.details}: memo.md`,
    ko.faults.worktreeUnpushed("3"),
    `${ko.faults.worktreeUntracked("2")} ${ko.details}: ${names}`,
    ko.faults.worktreeNested("/x/2/build/inner"),
    `${ko.faults.worktreeUnchecked} ${ko.faults.gitListTooLarge}`,
  ]);
  assert.equal(await p.off(), true);
  // Nothing is promised or agreed to while it stays.
  assert.equal(await p.visible("#remove-ignored"), false);
  assert.equal(await p.visible("#remove-text"), false);
  await p.shot("remove-kept");

  // Looked at once more without another way in.
  await p.finds("w2", {});
  await page.focus("#remove-again");
  await page.keyboard.press("Enter");
  await p.ok("free", p.off, false);
  assert.deepEqual(await p.reasons(), []);
  await p.ok("the focus stays inside", p.focus, "remove-stay");
  assert.deepEqual(await p.removes(), []);
}

export async function removeNamesWhatGitIgnores() {
  const p = await start();
  const { page } = p;
  await p.finds("w2", { ignored: [".env", "node_modules/"], stamp: "one" });
  await p.ask(2);
  await p.ok("named", () => p.text("#remove-ignored-names"), ".env\nnode_modules/");
  assert.equal(await p.text("#remove-ignored-count"), ko.removeIgnored(2));
  assert.equal(await p.off(), true);
  await page.check("#remove-consent");
  assert.equal(await p.off(), false);
  await page.uncheck("#remove-consent");
  assert.equal(await p.off(), true);
  await page.check("#remove-consent");
  await p.shot("remove-ignored");

  // Another one came after the list was shown. It is named, and agreed to by itself.
  await p.finds("w2", { ignored: [".env", "key.local", "node_modules/"], stamp: "two" });
  await page.click("#remove-agree");
  await p.ok("said", () => p.text("#remove-error"), ko.faults.worktreeRemovalChanged);
  await p.ok("named again", () => p.text("#remove-ignored-names"), ".env\nkey.local\nnode_modules/");
  assert.equal(await page.isChecked("#remove-consent"), false);
  assert.equal(await p.off(), true);
  await p.ok("focus", p.focus, "remove-stay");
  assert.equal(await page.locator("#room-select option[value=w2]").count(), 1);
  await page.check("#remove-consent");
  await page.click("#remove-agree");
  await p.ok("closed", () => p.visible("#remove-dialog"), false);
  assert.deepEqual(await p.removes(), [["w2", "one"], ["w2", "two"]]);
}

export async function removeSaysWhatIsLeft() {
  const p = await start();
  const { page } = p;
  // A failed move leaves the worktree available for another review.
  await p.ask(2);
  await p.ok("ready", p.off, false);
  await page.evaluate(() => { fake.removeErrors = [{ code: "worktreeMoveFailed" }]; });
  await page.click("#remove-agree");
  await p.ok("said", () => p.text("#remove-error"), ko.faults.worktreeMoveFailed);
  await p.ok("again", p.off, false);

  // It stopped halfway, so it cannot be looked at any more. What is left is said outside as well.
  await page.evaluate(() => {
    const kept = { code: "worktreeFilesKept", value: "/x/2" };
    fake.removeErrors = [kept];
    fake.keptRemovals = [kept];
    fake.lookErrors = [{ code: "worktreeChanged" }];
    fake.missingRooms = ["w2"];
  });
  await page.click("#remove-agree");
  const left = ko.faults.worktreeFilesKept("/x/2");
  await p.ok("said", () => p.text("#remove-error"), left);
  assert.equal(await p.off(), true);
  assert.equal(await p.visible("#remove-text"), false);
  await p.shot("remove-halfway");
  await page.keyboard.press("Escape");
  await p.ok("closed", () => p.visible("#remove-dialog"), false);
  assert.equal(await p.text("#notice-text"), left);

  // An unresolved removal is also reported when the question is closed before that look ends.
  await page.evaluate(() => { fake.keptRemovals = []; });
  await page.click("#refresh");
  await p.ask(4);
  await p.ok("ready", p.off, false);
  await page.evaluate(() => {
    fake.removeErrors = [{ code: "worktreeRemovalRecovery", value: "/x/4" }];
    gate("look " + (fake.looks.length + 1));
  });
  await page.click("#remove-agree");
  await p.ok("said", () => p.text("#remove-error"), ko.faults.worktreeRemovalRecovery("/x/4"));
  await page.keyboard.press("Escape");
  await p.ok("said outside", () => p.text("#notice-text"), ko.faults.worktreeRemovalRecovery("/x/4"));
}

export async function removeReportsConversationLinks() {
  const cases = [
    { name: "codex", agents: ["codex"], records: ["conversations.json"] },
    { name: "claude", agents: ["claude-code"], records: ["claude-conversations.json"] },
    { name: "both", agents: ["codex", "claude-code"], records: ["conversations.json", "claude-conversations.json"] },
    { name: "neither", agents: [], records: [] },
  ];
  for (const language of ["ko", "en"]) {
    const p = await start({ viewport: { width: 720, height: 560 } });
    const { page } = p;
    const t = sentences[language];
    await page.evaluate((language) => chooseLanguage(language), language);
    for (const [i, { name, agents, records }] of cases.entries()) {
      const room = i + 2;
      await page.evaluate(([id, agents]) => {
        fake.agentChoices[id] = agents.at(-1) ?? "codex";
        fake.offers[id] = agents.includes("codex") ? "ready" : "none";
        fake.claudeOffers[id] = agents.includes("claude-code") ? "ready" : "none";
        fake.unclearedConversations = agents;
      }, [`w${room}`, agents]);
      if (name === "neither") await p.finds(`w${room}`, { branch: null });
      await p.ask(room);
      await p.ok("ready", p.off, false);
      assert.match(await p.text("#remove-text"), language === "ko"
        ? /세션 도구에 저장된 대화 기록\(있는 경우\)/
        : /any conversation history saved by session tools/);
      await p.shot(`remove-conversation-dialog-${language}-${name}`);

      const worktree = (await p.text("#remove-target")).split("\n")[0];
      await page.click("#remove-agree");
      await p.ok("closed after removal", () => p.visible("#remove-dialog"), false);
      await p.ok("worktree off the list", () => page.locator(`#room-select option[value=w${room}]`).count(), 0);
      const notice = await p.text("#notice-text");
      const success = t.removedToTrash(worktree);
      assert(notice.startsWith(success), notice);
      assert.deepEqual(notice.match(/(?:claude-)?conversations\.json/g) ?? [], records);
      if (records.length) {
        for (const tool of agents) assert(notice.includes(tool === "codex" ? "Codex" : "Claude Code"), notice);
        assert(notice.includes(t.informationTitle), notice);
        await p.shot(`remove-conversation-warning-${language}-${name}`);
      } else {
        assert.equal(notice, success);
      }
    }
  }
}

export async function removeAnswersForTheOneOnScreen() {
  const p = await start();
  const { page } = p;
  await p.finds("w2", { branch: "late", stamp: "of w2" });
  await page.evaluate(() => { gate("look 1"); gate("look 3"); });
  await p.ask(2);
  await p.ok("looking", () => p.text("#remove-status"), ko.removeChecking);
  assert.equal(await p.off(), true);
  await page.keyboard.press("Escape");
  await p.ask(4);
  await p.ok("ready", p.off, false);
  await page.evaluate(() => fake.release["look 1"]());
  await page.waitForTimeout(150);
  assert.equal(await p.text("#remove-target"), "바위\n/x/4\n숲 · b4");
  // An answer to a closed question says nothing, not even a failure.
  await page.keyboard.press("Escape");
  await page.evaluate(() => { fake.lookErrors = [{ code: "worktreeChanged" }]; });
  await p.ask(6);
  await page.keyboard.press("Escape");
  await page.evaluate(() => fake.release["look 3"]());
  await page.waitForTimeout(150);
  assert.equal(await p.visible("#notice"), false);
  await p.ask(4);
  await p.ok("ready", p.off, false);
  assert.equal(await p.text("#remove-error"), "");
  await page.click("#remove-agree");
  await p.ok("closed", () => p.visible("#remove-dialog"), false);
  assert.deepEqual(await p.removes(), [["w4", "s1"]]);
}

// Residents at their seats: one leaves, the others stay where they are, and its ended session goes.
export async function removeFreesTheSeat() {
  const p = helped(await open({ reducedMotion: "reduce" }));
  const { page } = p;
  const seats = () => page.evaluate(() => JSON.parse(localStorage.getItem("agent-office.resident-seats")));
  await p.ok("seated", async () => (await seats()).length, 12);
  const before = await seats();
  const next = before[before.findIndex(({ id }) => id === "w3") + 1].id;
  await page.evaluate(() => {
    fake.sessions.w3 = { id: 4, state: "exited", queue: [], out: [], input: "" };
    // A warning about another project keeps the seats of what is missing.
    fake.warnings = [{ project: "옛집", worktree: null, fault: { code: "repositoryMissing" } }];
  });
  await page.selectOption("#room-select", "w3");
  await page.click("#refresh");
  await p.ok("warned", () => p.visible("#notice"));
  await page.locator(".worksite[data-desk=w3]").click();
  await page.click("#robot-open");
  await p.ok("offered", () => p.visible("#terminal-remove"));
  await page.evaluate(() => { window.endedTerminal = document.querySelector("#terminal-output .xterm"); });
  await page.click("#terminal-remove");
  await p.ok("ready", p.off, false);
  await page.click("#remove-agree");
  await p.ok("closed", () => p.visible("#remove-dialog"), false);
  assert.deepEqual(await seats(), before.filter(({ id }) => id !== "w3"));
  await p.ok("the next one", () => page.evaluate(() => document.activeElement.dataset.desk), next);
  assert.equal(await page.evaluate(() => endedTerminal?.parentElement ?? null), null);
  await page.click("#refresh");
  await page.waitForTimeout(200);
  assert.equal((await seats()).some(({ id }) => id === "w3"), false);
}

export async function removeInASmallWindow() {
  for (const language of ["ko", "en"]) {
    const p = await start({ viewport: { width: 720, height: 560 } });
    const { page } = p;
    const t = sentences[language];
    await page.evaluate((language) => chooseLanguage(language), language);
    const fits = async (what) => {
      const found = await page.evaluate(() => {
        const dialog = document.querySelector("#remove-dialog");
        const box = dialog.getBoundingClientRect();
        const wide = [dialog, ...dialog.querySelectorAll("*")].filter((node) => node.clientWidth && node.scrollWidth > node.clientWidth + 1);
        return { inside: box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight,
          wide: wide.map((node) => node.id || node.tagName) };
      });
      assert.deepEqual(found, { inside: true, wide: [] }, `${language} ${what}`);
      // Every button can be reached, by scrolling where it has to be.
      for (const id of ["remove-agree", "remove-stay"]) {
        const seen = await page.evaluate((id) => {
          const button = document.getElementById(id);
          button.scrollIntoView({ block: "nearest" });
          const box = button.getBoundingClientRect();
          return button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
        }, id);
        assert(seen, `${language} ${what} ${id}`);
      }
      await p.shot(`remove-small-${what}-${language}`);
    };
    const files = Array.from({ length: 400 }, (_, i) => `packages/a-rather-long-folder-name/generated/output-${i}.bin`);
    await p.finds("w2", { branch: "feature/" + "long-".repeat(20), ignored: files });
    await p.show(2);
    await p.ok("offered", () => p.visible("#terminal-remove"));
    // The three buttons and the one that closes the panel stay inside its header.
    const header = await page.evaluate(() => {
      const all = ["terminal-create", "terminal-files", "terminal-remove", "terminal-close"].map((id) => document.getElementById(id).getBoundingClientRect());
      const hit = all.some((a, i) => all.slice(i + 1).some((b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom));
      return { hit, inside: all.every((box) => box.left >= 0 && box.right <= innerWidth) };
    });
    assert.deepEqual(header, { hit: false, inside: true });
    await p.shot(`remove-small-panel-${language}`);
    await page.click("#terminal-remove");
    await p.ok("named", () => p.text("#remove-ignored-count"), t.removeIgnored(400));
    // The names scroll by themselves, with the keys too.
    await page.focus("#remove-ignored-names");
    await page.keyboard.press("End");
    await p.ok("scrolled", () => page.evaluate(() => document.querySelector("#remove-ignored-names").scrollTop > 0));
    await fits("ignored");
    await page.keyboard.press("Escape");

    await p.finds("w2", { blocks: ["worktreeEdited", "worktreeUntracked", "worktreeHidden", "worktreeDrafts", "worktreeUnpushed"]
      .map((code) => ({ code, value: "12", detail: files.slice(0, 5).join(", ") })) });
    await page.click("#terminal-remove");
    await p.ok("said", () => page.locator("#remove-reasons li").count(), 5);
    await fits("kept");
    // The language changes while the question is open.
    await page.evaluate((other) => chooseLanguage(other), language === "ko" ? "en" : "ko");
    const other = sentences[language === "ko" ? "en" : "ko"];
    await p.ok("in the other language", () => p.text("#remove-status"), other.removeBlocked);
  }
}

export async function removeLostCommitsNeedsFreshConsent() {
  const p = await start();
  const { page } = p;
  const hash = "a".repeat(40);
  await p.finds("w3", { stamp: "old", commits: [{ hash, title: "detached work" }] });
  await p.ask(3);
  await p.ok("listed the hash and title", () => p.text("#remove-commits-names"), `${hash} detached work`);
  await p.shot("remove-commits");
  assert.equal(await p.off(), true);
  await page.check("#remove-commits-consent");
  await p.finds("w3", { stamp: "new", commits: [{ hash, title: "detached work" }, { hash: "b".repeat(40), title: "late work" }] });
  await page.click("#remove-agree");
  await p.checked();
  assert.equal(await page.locator("#remove-commits-consent").isChecked(), false);
  assert.equal(await p.off(), true);
  assert.match(await p.text("#remove-commits-names"), /late work/);
  await page.check("#remove-commits-consent");
  await page.click("#remove-agree");
  await p.ok("removed after new consent", () => p.visible("#remove-dialog"), false);
}

export async function removeShowsKeptFilesOnStart() {
  const target = "/work/.mossband-kept-removal-example";
  for (const [language, locale] of [["ko", "ko-KR"], ["en", "en-US"]]) {
    const p = helped(await open({ locale, keptRemovals: [{ code: "worktreeFilesKept", value: target }] }));
    await p.ok("kept folder shown on start", () => p.text("#notice-text"), sentences[language].faults.worktreeFilesKept(target));
    await p.shot(`remove-kept-start-${language}`);
  }
}

export async function removeReportsTrashRefusal() {
  const p = await start();
  const { page } = p;
  await p.ask(2);
  const name = (await p.text("#remove-target")).split("\n")[0];
  const target = "/work/.mossband-kept-after-refusal";
  await page.evaluate((value) => {
    fake.trashed = false;
    fake.keptRemovals = [{ code: "worktreeFilesKept", value }];
  }, target);
  await page.click("#remove-agree");
  await p.ok("closed", () => p.visible("#remove-dialog"), false);
  await p.ok("says where the folder is", () => p.text("#notice-text"),
    `${ko.removed(name)}\n${ko.faults.worktreeFilesKept(target)}`);
}
