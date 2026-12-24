import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { ActivityWatch, describeActivity } from "../src/activity.ts";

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
  const watch = new ActivityWatch((id) => new Promise((resolve, reject) => {
    state.most = Math.max(state.most, ++state.open);
    const end = (finish) => (value) => { state.open--; finish(value); };
    calls.push({ id, resolve: end(resolve), reject: end(reject) });
  }), () => { state.changes++; }, () => state.paused, interval);
  return { calls, state, watch };
}

test("an answer for the resident chosen before never appears on another", async () => {
  const { calls, state, watch } = backend();
  assert.equal(watch.watch("a"), "checking");
  assert.equal(watch.watch("b"), "checking");
  assert.equal(calls.length, 1);
  calls[0].resolve("test");
  await sleep(0);
  assert.equal(watch.watch("b"), "checking");
  assert.equal(calls[1].id, "b");
  calls[1].resolve("edit");
  await sleep(0);
  assert.equal(watch.watch("b"), "edit");
  assert.equal(watch.watch("a"), "checking");
  assert.equal(state.most, 1);
  watch.watch(undefined);
});

test("the open bubble follows a new task, survives a failed read, and asks nothing once closed or hidden", async () => {
  const { calls, state, watch } = backend();
  const answer = async (finish) => {
    while (!state.open) await sleep(1);
    finish(calls.at(-1));
    await sleep(0);
    return watch.watch("a");
  };
  watch.watch("a");
  assert.equal((await answer((call) => call.resolve("test"))), "test");
  await answer((call) => call.resolve("test"));
  assert.equal(state.changes, 1);
  assert.equal(await answer((call) => call.reject(new Error("lost"))), "failed");
  assert.equal((await answer((call) => call.resolve("edit"))), "edit");
  assert.equal(state.changes, 3);

  state.paused = true;
  const asked = calls.length;
  await sleep(40);
  assert.equal(calls.length, asked);
  state.paused = false;
  assert.equal((await answer((call) => call.resolve("build"))), "build");
  watch.watch(undefined);
  const closed = calls.length;
  await sleep(40);
  assert.equal(calls.length, closed);
  assert.equal(state.most, 1);
});
