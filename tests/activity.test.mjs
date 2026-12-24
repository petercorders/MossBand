import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { ActivityWatch, describeActivity, isResting } from "../src/activity.ts";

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
    else calls.at(-1).resolve(reports);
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
