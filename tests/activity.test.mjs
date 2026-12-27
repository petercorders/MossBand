import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  ActivityWatch, describeActivity, describeChange, describeWait, isResting, longestFirst, standing, waitedText,
} from "../src/activity.ts";
import { Lowered } from "../src/lowered.ts";
import { speak } from "../src/text.ts";

speak("ko");

const names = [
  "request", "working", "test", "build", "install", "git", "read", "edit", "command", "plan",
  "delegate", "external", "tool", "done", "interrupted", "quiet",
];

test("every activity has its own short fixed sentence", () => {
  const texts = names.map((name) => describeActivity(name, "running").text);
  assert.equal(new Set(texts).size, names.length);
  for (const text of texts) assert.match(text, /^[가-힣A-Za-z ]{4,14}$/);
  assert.equal(describeActivity("test", "running").text, "테스트 실행 중");
  assert.equal(describeActivity("edit", "running").text, "파일 수정 중");
  assert.equal(describeActivity("read", "running").text, "관련 코드 찾는 중");
  assert.equal(describeActivity("request", "running").text, "요청 확인 중");
});

test("anything unconfirmed or unknown is never quoted or shown as work", () => {
  const text = (activity, state = "running") => describeActivity(activity, state).text;
  assert.equal(text("checking"), "확인 중…");
  assert.equal(text("failed"), "확인할 수 없음");
  for (const value of ["none", null, undefined, "hunter2", "toString", { text: "hunter2" }]) {
    assert.equal(text(value), "작업 정보 없음");
    assert(!describeActivity(value, "running").hint.includes("hunter2"));
  }
  assert.equal(text("test", "exited"), "세션 종료됨");
  assert.equal(text("test", "unknown"), "작업 정보 없음");
});

// A report alone, or a report with a wait.
const rooms = (...ids) => ids.map((id) => ({ id, sessionId: 1 }));
const conditions = (reports) => Object.fromEntries(Object.entries(reports).map(([id, value]) =>
  [id, { sessionId: 1, ...(value && typeof value === "object" ? value : { report: value, waiting: null }) }]));
const asks = (kind, seconds, report = "command", number = 1) => ({ report, waiting: { number, kind, seconds } });

function backend({ interval = 5 } = {}) {
  const calls = [];
  const state = { paused: false, changes: 0, open: 0, most: 0 };
  const watch = new ActivityWatch(() => new Promise((resolve, reject) => {
    state.most = Math.max(state.most, ++state.open);
    const end = (finish) => (value) => { state.open--; finish(value); };
    calls.push({ resolve: end(resolve), reject: end(reject) });
  }), () => { state.changes++; }, () => state.paused, interval);
  const answer = async (reports) => {
    while (!state.open) await sleep(1);
    if (reports instanceof Error) calls.at(-1).reject(reports);
    else calls.at(-1).resolve(conditions(reports));
    await sleep(0);
  };
  return { calls, state, watch, answer };
}

test("only a normally finished answer or an ended process is a reason to rest", async () => {
  const { watch, answer } = backend();
  watch.watch(rooms("a"));
  assert.equal(watch.answered("a"), false);
  for (const report of [...names, "none", null, "Done", "stop"]) {
    await answer({ a: report });
    assert.equal(watch.answered("a"), report === "done", `${report}`);
  }
  watch.watch(rooms());
  const rests = (state) => [false, true].map((answered) => isResting(state, answered));
  assert.deepEqual(rests("running"), [false, true]);
  assert.deepEqual(rests("exited"), [true, true]);
  assert.deepEqual(rests("unknown"), [false, false]);
  assert.deepEqual(rests("idle"), [false, false]);
});

test("sessions are told apart, and a missing one has no information", async () => {
  const { watch, answer, state } = backend();
  watch.watch(rooms("a", "b", "c"));
  await answer({ a: "done", b: "test", other: "done" });
  assert.deepEqual(["a", "b", "c", "other"].map((id) => watch.answered(id)), [true, false, false, false]);
  assert.deepEqual(["a", "b", "c", "other"].map((id) => watch.activity(id)), ["done", "test", null, "checking"]);
  await answer({ a: "request", b: "done" });
  assert.deepEqual(["a", "b", "c"].map((id) => watch.answered(id)), [false, true, false]);
  assert.equal(state.changes, 2);
  watch.watch(rooms());
});

test("a late answer about an ended session never reaches the next session of that worktree", async () => {
  const { calls, watch, answer, state } = backend();
  watch.watch(rooms("a"));
  watch.watch(rooms());
  watch.watch(rooms("a"));
  assert.equal(calls.length, 1);
  await answer({ a: "done" });
  assert.equal(watch.activity("a"), "checking");
  assert.equal(watch.answered("a"), false);
  assert.equal(calls.length, 2);
  await answer({ a: "none" });
  assert.equal(watch.activity("a"), "none");
  assert.equal(state.most, 1);
  watch.watch(rooms());
});

test("a running replacement has none of the previous PTY's activity", async () => {
  const { watch, answer } = backend();
  watch.watch(rooms("a"));
  const previous = asks("permission", 17, "done");
  await answer({ a: previous });
  assert.equal(watch.answered("a"), true);
  assert.equal(watch.waiting("a").kind, "permission");

  void watch.refresh();
  watch.watch([{ id: "a", sessionId: 2 }]);
  try {
    assert.equal(watch.activity("a"), "checking");
    assert.equal(watch.answered("a"), false);
    assert.equal(watch.waiting("a"), undefined);
    // One reply was in flight already; the next command can also see a different session.
    await answer({ a: previous });
    await answer({ a: previous });
    assert.equal(watch.activity("a"), "checking");
    assert.equal(watch.answered("a"), false);
    assert.equal(watch.waiting("a"), undefined);

    await answer({ a: { sessionId: 2, ...asks("question", 0, "command", 2) } });
    assert.equal(watch.activity("a"), "command");
    assert.equal(watch.waiting("a").kind, "question");
  } finally {
    watch.watch([]);
  }
});

test("a replacement's answer can reach the page before its snapshot", async () => {
  const { watch, answer } = backend();
  watch.watch(rooms("a"));
  try {
    await answer({ a: asks("permission", 17, "done") });
    assert.equal(watch.answered("a"), true);
    assert.equal(watch.waiting("a").kind, "permission");
    await answer({ a: { sessionId: 2, ...asks("question", 0, "command", 2) } });
    assert.equal(watch.activity("a"), "checking");
    assert.equal(watch.answered("a"), false);
    assert.equal(watch.waiting("a"), undefined);
    await answer({ a: asks("permission", 18, "done") });
    assert.equal(watch.activity("a"), "checking");
    assert.equal(watch.waiting("a"), undefined);
  } finally {
    watch.watch([]);
  }
});

test("a failed read shows no activity but neither starts nor ends a rest", async () => {
  const { watch, answer } = backend();
  watch.watch(rooms("a"));
  await answer(new Error("lost"));
  assert.equal(watch.activity("a"), "failed");
  assert.equal(watch.answered("a"), false);
  await answer({ a: "done" });
  await answer(new Error("lost"));
  assert.equal(watch.activity("a"), "failed");
  assert.equal(watch.answered("a"), true);
  await answer({ a: "request" });
  assert.equal(watch.answered("a"), false);
  watch.watch(rooms());
});

test("nothing is asked while hidden, and coming back asks at once, also during a slow answer", async () => {
  const { calls, state, watch, answer } = backend({ interval: 30 });
  watch.watch(rooms("a"));
  await answer({ a: "done" });
  state.paused = true;
  await sleep(100);
  assert.equal(calls.length, 1);
  state.paused = false;
  watch.refresh();
  assert.equal(calls.length, 2);
  // Shown again while an answer from before is still on its way, which is not the one to wait for.
  let answered = false;
  void watch.refresh().then(() => { answered = true; });
  assert.equal(calls.length, 2);
  await answer({ a: "done" });
  assert.equal(calls.length, 3);
  assert.equal(answered, false);
  await answer({ a: "request" });
  assert.equal(watch.answered("a"), false);
  assert.equal(answered, true);
  assert.equal(state.most, 1);
  watch.watch(rooms());
  // With nobody to ask about there is nothing to wait for.
  assert.equal(await Promise.race([watch.refresh().then(() => "done"), new Promise((ok) => setImmediate(ok, "waits"))]), "done");
  const closed = calls.length;
  await sleep(100);
  assert.equal(calls.length, closed);
});

test("only a confirmed approval or question is a wait, and it ends with the next answer", async () => {
  const { watch, answer, state } = backend();
  watch.watch(rooms("a", "b"));
  assert.equal(watch.waiting("a"), undefined);
  await answer({ a: asks("permission", 5), b: "command" });
  assert.deepEqual(watch.waiting("a"), { number: 1, kind: "permission", seconds: 5 });
  assert.equal(watch.waiting("b"), undefined);
  assert.equal(watch.waiting("other"), undefined);
  // The time goes on, so the window is told again although nothing else changed.
  const changes = state.changes;
  await answer({ a: asks("permission", 65), b: "command" });
  assert.equal(state.changes, changes + 1);
  assert.equal(watch.waiting("a").seconds, 65);
  await answer({ a: "command", b: asks("question", 0) });
  assert.equal(state.changes, changes + 2);
  assert.equal(watch.waiting("a"), undefined);
  assert.equal(watch.waiting("b").kind, "question");
  for (const wait of [
    asks("auth", 3), asks("hunter2", 3), asks("toString", 3), asks("permission", -1), asks("permission", null),
    asks("permission"), asks(undefined, 3), asks("permission", 3, "command", null), asks("permission", 3, "command", "2"), { report: "command" }, { report: "done", waiting: "permission" },
  ]) {
    await answer({ a: wait, b: asks("question", 1) });
    assert.equal(watch.waiting("a"), undefined, JSON.stringify(wait));
  }
  watch.watch(rooms());
  assert.equal(watch.waiting("b"), undefined);
});

test("a failed or late answer never keeps or starts a wait", async () => {
  const { watch, answer } = backend();
  watch.watch(rooms("a"));
  await answer({ a: asks("permission", 5) });
  await answer(new Error("lost"));
  assert.equal(watch.waiting("a"), undefined);
  await answer({ a: asks("permission", 7) });
  assert.equal(watch.waiting("a").seconds, 7);
  // The session is replaced while a question about it is on its way.
  await sleep(10);
  watch.watch(rooms());
  watch.watch(rooms("a"));
  await answer({ a: asks("permission", 9) });
  assert.equal(watch.waiting("a"), undefined);
  await answer({ a: "none" });
  assert.equal(watch.waiting("a"), undefined);
  watch.watch(rooms());
});

test("whoever needs the user does not rest until that is over", () => {
  assert.equal(isResting("running", true, true), false);
  assert.equal(isResting("running", true, false), true);
  assert.equal(isResting("running", false, true), false);
  assert.equal(isResting("exited", false, true), true);
});

test("who has waited longest comes first, with short fixed words and a readable time", () => {
  const callers = [["a", 5], ["b", 4000], ["c", 5], ["d", 61]].map(([id, seconds]) => ({ id, seconds }));
  assert.deepEqual(longestFirst(callers).map(({ id }) => id), ["b", "d", "a", "c"]);
  assert.equal(callers[0].id, "a");
  const times = [[0, "방금"], [59, "방금"], [60, "1분째"], [3599, "59분째"], [3600, "1시간째"], [7500, "2시간 5분째"], [90_000, "25시간째"]];
  for (const [seconds, text] of times) assert.equal(waitedText(seconds), text);
  assert.deepEqual(describeWait("permission"), { mark: "승인 필요", reason: "승인을 기다리는 중" });
  assert.deepEqual(describeWait("question"), { mark: "답변 필요", reason: "답변을 기다리는 중" });
});

test("a change is told once, and going on with the work is no news", () => {
  assert.equal(standing("running", false), "working");
  assert.equal(standing("running", true), "answered");
  assert.equal(standing("running", false, "question"), "question");
  assert.equal(standing("exited", true), "exited");
  // From the start only somebody who waits is news.
  for (const now of ["answered", "working", "exited", "unknown", "idle"]) assert.equal(describeChange(undefined, now, false), "", now);
  assert.equal(describeChange(undefined, "permission", true), describeWait("permission").reason);
  assert.equal(describeChange("permission", "permission", false), "");
  assert.equal(describeChange("permission", "permission", true), describeWait("permission").reason);
  assert.equal(describeChange("permission", "question", true), describeWait("question").reason);
  assert.equal(describeChange("question", "working", false), "");
  assert.equal(describeChange("working", "answered", false), "응답을 마치고 대기 중");
  assert.equal(describeChange("answered", "answered", false), "");
  assert.equal(describeChange("working", "exited", false), "프로세스 종료");
  assert.equal(describeChange("working", "unknown", false), "상태 미확인");
  // The same wait again, after its session could not be read.
  assert.equal(describeChange("unknown", "permission", false), "");
  assert.equal(describeChange("exited", "working", false), "");
});

test("an old wait cannot replace a newer wait or return after a confirmed clear", async () => {
  const { watch, answer } = backend();
  watch.watch(rooms("a"));
  await answer({ a: asks("permission", 5, "command", 4) });
  await answer({ a: asks("question", 0, "command", 7) });
  await answer({ a: asks("permission", 9, "done", 4) });
  assert.equal(watch.waiting("a").number, 7);
  assert.equal(watch.activity("a"), "command");
  await answer({ a: { report: "command", waiting: null, endedWait: 7 } });
  await answer({ a: asks("question", 20, "done", 7) });
  assert.equal(watch.waiting("a"), undefined);
  assert.equal(watch.activity("a"), "command");
  await answer({ a: asks("permission", 1, "command", 8) });
  assert.equal(watch.waiting("a").number, 8);
  watch.watch(rooms());
});

test("a hand goes down for ten minutes of its own wait, comes back once, and then stays down", () => {
  const lowered = new Lowered();
  const at = (seconds, number = 1) => ({ number, kind: "permission", seconds });
  assert.equal(lowered.has("a", at(30)), false);
  lowered.lower("a", at(30));
  assert.equal(lowered.has("a", at(30)), true);
  assert.equal(lowered.has("a", at(629)), true);
  // Pressing twice is not taking it down twice.
  lowered.lower("a", at(31));
  assert.equal(lowered.returned("a", at(629)), false);
  assert.equal(lowered.has("a", at(630)), false);
  assert.equal(lowered.returned("a", at(630)), true);
  assert.equal(lowered.has("b", at(40)), false);
  lowered.lower("a", at(700));
  assert.equal(lowered.has("a", at(1_000_000)), true);
  // The next question wins, whatever was taken down before it.
  assert.equal(lowered.has("a", at(0, 2)), false);
  assert.equal(lowered.returned("a", at(0, 2)), false);
  lowered.lower("a", at(5, 2));
  assert.equal(lowered.has("a", at(605, 2)), false);
  // The clock was set back: it does not go down and come back once more.
  assert.equal(lowered.has("a", at(300, 2)), false);
  // A page that loads again knows all of it, and nothing that is not its own.
  const kept = new Lowered(JSON.parse(JSON.stringify(lowered)));
  assert.equal(kept.returned("a", at(700, 2)), true);
  kept.lower("a", at(700, 2));
  assert.equal(new Lowered(JSON.parse(JSON.stringify(kept))).has("a", at(1_000_000, 2)), true);
  for (const saved of [null, "x", [1], [["a"]], [["a", { number: 2, until: null, state: "down" }]], [["a", { number: 2, until: 1, state: "x" }]]]) {
    assert.equal(new Lowered(saved).has("a", at(0, 2)), false);
  }
});

test("one wait is told once and comes back once, through a hundred lost reads, sleeps and returns", async () => {
  const { watch, answer, state } = backend({ interval: 1 });
  const lowered = new Lowered();
  let told = 0, last = 0, raised = 0, up = false;
  watch.watch(rooms("a"));
  for (let round = 0; round < 100; round++) {
    const lost = [() => new Error("lost"), () => ({ a: "command" }), undefined][round % 3];
    if (lost) await answer(lost());
    else { state.paused = true; await sleep(2); state.paused = false; watch.refresh(); }
    await answer({ a: asks("question", round * 20, "command", 3) });
    const waiting = watch.waiting("a");
    if (describeChange("unknown", "question", waiting.number > last)) told++;
    last = waiting.number;
    const now = !lowered.has("a", waiting);
    if (now && !up) raised++;
    up = now;
    if (round === 1) { lowered.lower("a", waiting); up = false; }
  }
  assert.equal(told, 1);
  assert.equal(raised, 2);
  watch.watch(rooms());
});
