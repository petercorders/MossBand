import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  ActivityWatch, describeActivity, describeChange, describeWait, isResting, longestFirst, standing, waitedText,
} from "../src/activity.ts";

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
const conditions = (reports) => Object.fromEntries(Object.entries(reports).map(([id, value]) =>
  [id, value && typeof value === "object" ? value : { report: value, waiting: null }]));
const asks = (kind, seconds, report = "command") => ({ report, waiting: { kind, seconds } });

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
  watch.watch(["a"]);
  assert.equal(watch.answered("a"), false);
  for (const report of [...names, "none", null, "Done", "stop"]) {
    await answer({ a: report });
    assert.equal(watch.answered("a"), report === "done", `${report}`);
  }
  watch.watch([]);
  const rests = (state) => [false, true].map((answered) => isResting(state, answered));
  assert.deepEqual(rests("running"), [false, true]);
  assert.deepEqual(rests("exited"), [true, true]);
  assert.deepEqual(rests("unknown"), [false, false]);
  assert.deepEqual(rests("idle"), [false, false]);
});

test("sessions are told apart, and a missing one has no information", async () => {
  const { watch, answer, state } = backend();
  watch.watch(["a", "b", "c"]);
  await answer({ a: "done", b: "test", other: "done" });
  assert.deepEqual(["a", "b", "c", "other"].map((id) => watch.answered(id)), [true, false, false, false]);
  assert.deepEqual(["a", "b", "c", "other"].map((id) => watch.activity(id)), ["done", "test", null, "checking"]);
  await answer({ a: "request", b: "done" });
  assert.deepEqual(["a", "b", "c"].map((id) => watch.answered(id)), [false, true, false]);
  assert.equal(state.changes, 2);
  watch.watch([]);
});

test("a late answer about an ended session never reaches the next session of that worktree", async () => {
  const { calls, watch, answer, state } = backend();
  watch.watch(["a"]);
  watch.watch([]);
  watch.watch(["a"]);
  assert.equal(calls.length, 1);
  await answer({ a: "done" });
  assert.equal(watch.activity("a"), "checking");
  assert.equal(watch.answered("a"), false);
  assert.equal(calls.length, 2);
  await answer({ a: "none" });
  assert.equal(watch.activity("a"), "none");
  assert.equal(state.most, 1);
  watch.watch([]);
});

test("a failed read shows no activity but neither starts nor ends a rest", async () => {
  const { watch, answer } = backend();
  watch.watch(["a"]);
  await answer(new Error("lost"));
  assert.equal(watch.activity("a"), "failed");
  assert.equal(watch.answered("a"), false);
  await answer({ a: "done" });
  await answer(new Error("lost"));
  assert.equal(watch.activity("a"), "failed");
  assert.equal(watch.answered("a"), true);
  await answer({ a: "request" });
  assert.equal(watch.answered("a"), false);
  watch.watch([]);
});

test("nothing is asked while hidden, and coming back asks at once, also during a slow answer", async () => {
  const { calls, state, watch, answer } = backend({ interval: 30 });
  watch.watch(["a"]);
  await answer({ a: "done" });
  state.paused = true;
  await sleep(100);
  assert.equal(calls.length, 1);
  state.paused = false;
  watch.refresh();
  assert.equal(calls.length, 2);
  // Shown again while an answer from before is still on its way.
  watch.refresh();
  assert.equal(calls.length, 2);
  await answer({ a: "done" });
  assert.equal(calls.length, 3);
  await answer({ a: "request" });
  assert.equal(watch.answered("a"), false);
  assert.equal(state.most, 1);
  watch.watch([]);
  const closed = calls.length;
  await sleep(100);
  assert.equal(calls.length, closed);
});

test("only a confirmed approval or question is a wait, and it ends with the next answer", async () => {
  const { watch, answer, state } = backend();
  watch.watch(["a", "b"]);
  assert.equal(watch.waiting("a"), undefined);
  await answer({ a: asks("permission", 5), b: "command" });
  assert.deepEqual(watch.waiting("a"), { kind: "permission", seconds: 5 });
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
    asks("permission"), asks(undefined, 3), { report: "command" }, { report: "done", waiting: "permission" },
  ]) {
    await answer({ a: wait, b: asks("question", 1) });
    assert.equal(watch.waiting("a"), undefined, JSON.stringify(wait));
  }
  watch.watch([]);
  assert.equal(watch.waiting("b"), undefined);
});

test("a failed or late answer never keeps or starts a wait", async () => {
  const { watch, answer } = backend();
  watch.watch(["a"]);
  await answer({ a: asks("permission", 5) });
  await answer(new Error("lost"));
  assert.equal(watch.waiting("a"), undefined);
  await answer({ a: asks("permission", 7) });
  assert.equal(watch.waiting("a").seconds, 7);
  // The session is replaced while a question about it is on its way.
  await sleep(10);
  watch.watch([]);
  watch.watch(["a"]);
  await answer({ a: asks("permission", 9) });
  assert.equal(watch.waiting("a"), undefined);
  await answer({ a: "none" });
  assert.equal(watch.waiting("a"), undefined);
  watch.watch([]);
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
  for (const now of ["answered", "working", "exited", "unknown", "idle"]) assert.equal(describeChange(undefined, now), "", now);
  assert.equal(describeChange(undefined, "permission"), describeWait("permission").reason);
  assert.equal(describeChange("permission", "permission"), "");
  assert.equal(describeChange("permission", "permission", true), describeWait("permission").reason);
  assert.equal(describeChange("permission", "question"), describeWait("question").reason);
  assert.equal(describeChange("question", "working"), "");
  assert.equal(describeChange("working", "answered"), "응답을 마치고 대기 중");
  assert.equal(describeChange("working", "exited"), "프로세스 종료");
  assert.equal(describeChange("working", "unknown"), "상태 미확인");
  assert.equal(describeChange("exited", "working"), "");
});
