import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { ActivityWatch, describeActivity } from "../src/activity.ts";

const report = (text, more = {}) => ({ phase: "working", task: { kind: "text", text }, step: null, age: 0, ...more });

test("the line names the confirmed task and says when it is no longer current", () => {
  const line = (activity, state = "running") => {
    const { label, text } = describeActivity(activity, state);
    return `${label} | ${text}`;
  };
  assert.equal(line(report("로그인 수정", { step: "test" })), "지금 작업 · 테스트 | 로그인 수정");
  assert.equal(line(report("로그인 수정")), "지금 작업 | 로그인 수정");
  assert.equal(line(report("로그인 수정", { phase: "done" })), "마지막 작업 · 응답 완료 | 로그인 수정");
  assert.equal(line(report("로그인 수정", { phase: "interrupted" })), "마지막 작업 · 중단됨 | 로그인 수정");
  assert.equal(line(report("로그인 수정", { step: "test", age: 599 })), "지금 작업 · 테스트 | 로그인 수정");
  assert.equal(line(report("로그인 수정", { step: "test", age: 600 })), "마지막 확인 작업 · 10분 전 | 로그인 수정");
  assert.equal(line(report("로그인 수정", { age: 7300 })), "마지막 확인 작업 · 2시간 전 | 로그인 수정");
  assert.equal(line(report("로그인 수정", { step: "test" }), "exited"), "마지막 작업 | 로그인 수정");
  assert.equal(line(report("로그인 수정", { step: "test" }), "unknown"), "마지막 작업 | 로그인 수정");
});

test("without a confirmed task the line says so instead of guessing", () => {
  const text = (activity, state = "running") => describeActivity(activity, state).text;
  assert.equal(text("checking"), "확인 중…");
  assert.equal(text("failed"), "확인할 수 없음");
  assert.equal(text(null), "작업 정보 없음");
  assert.equal(text({ phase: "none", task: null, step: null, age: 0 }), "작업 정보 없음");
  assert.equal(text(null, "exited"), "작업 정보 없음");
  assert.equal(text(report("", { task: { kind: "private" } })), "비공개 정보가 포함된 요청");
  assert.equal(text(report("", { task: { kind: "unclear" } })), "요약할 수 없는 요청");
  assert.equal(text(report("", { task: { kind: "continue" } })), "이전 작업 이어서 진행");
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
  calls[0].resolve(report("a의 작업"));
  await sleep(0);
  assert.equal(watch.watch("b"), "checking");
  assert.equal(calls[1].id, "b");
  calls[1].resolve(report("b의 작업"));
  await sleep(0);
  assert.equal(watch.watch("b").task.text, "b의 작업");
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
  assert.equal((await answer((call) => call.resolve(report("첫 작업")))).task.text, "첫 작업");
  await answer((call) => call.resolve(report("첫 작업")));
  assert.equal(state.changes, 1);
  assert.equal(await answer((call) => call.reject(new Error("lost"))), "failed");
  assert.equal((await answer((call) => call.resolve(report("둘째 작업")))).task.text, "둘째 작업");
  assert.equal(state.changes, 3);

  state.paused = true;
  const asked = calls.length;
  await sleep(40);
  assert.equal(calls.length, asked);
  state.paused = false;
  assert.equal((await answer((call) => call.resolve(report("셋째 작업")))).task.text, "셋째 작업");
  watch.watch(undefined);
  const closed = calls.length;
  await sleep(40);
  assert.equal(calls.length, closed);
  assert.equal(state.most, 1);
});
