import assert from "node:assert/strict";
import { test } from "node:test";
import { findFileMatches, matchAtOrAfter, prepareFileReplacement } from "../src/editor-text-search.ts";

const signal = () => new AbortController().signal;
const find = (source, query, options = {}, cancel = signal()) =>
  findFileMatches(source, { query, matchCase: false, wholeWord: false, ...options }, cancel);

test("file search finds literal non-overlapping matches in CodeMirror positions", async () => {
  assert.deepEqual((await find("aaa", "")).ranges, []);
  assert.deepEqual((await find("aaa aa", "aa")).ranges, [0, 2, 4, 6]);
  assert.deepEqual((await find("[x].* + [x]e*", "[x].*")).ranges, [0, 5]);
  assert.deepEqual((await find("🙂 aa\n새 🙂 aa", "🙂 aa")).ranges, [0, 5, 8, 13]);
  const ranges = (await find("one ONE oner _one one_ one", "one", { wholeWord: true })).ranges;
  assert.deepEqual(ranges, [0, 3, 4, 7, 23, 26]);
  assert.equal(matchAtOrAfter(ranges, 2), 2);
  assert.equal(matchAtOrAfter(ranges, 23), 4);
  assert.equal(matchAtOrAfter(ranges, 27), 6);
  assert.deepEqual((await find("one ONE oner _one one_ one", "one", { wholeWord: true, matchCase: true })).ranges,
    [0, 3, 23, 26]);
});

test("canonically equivalent Korean matches keep original UTF-16 boundaries", async () => {
  const source = "앞한글 한글 한글 말한글뒤 🙂한글";
  for (const query of ["한글", "한글"]) {
    const matches = await find(source, query, { wholeWord: true });
    assert.deepEqual(matches.ranges, [4, 6, 7, 13, 21, 23]);
    const changed = await prepareFileReplacement(matches, null, "한글!", "\n", 1024, signal());
    assert.equal(changed.count, 3);
    assert.equal(source.slice(0, changed.from) + changed.insert + source.slice(changed.to), "앞한글 한글! 한글! 말한글뒤 🙂한글!");
  }
  assert.deepEqual((await find("e\u0301 é e", "é")).ranges, [0, 2, 3, 4]);
  assert.deepEqual((await find("e\u0301 é e", "e")).ranges, [5, 6]);
});

test("replace builds one bounded edit from original matches and checks serialized UTF-8 bytes", async () => {
  const matches = await find("aa\naa", "aa");
  const change = await prepareFileReplacement(matches, null, "aa\n🙂", "\r\n", 18, signal());
  assert.deepEqual(change, { from: 0, to: 5, insert: "aa\n🙂\naa\n🙂", count: 2 });
  assert.equal(await prepareFileReplacement(matches, null, "aa\n🙂", "\r\n", 17, signal()), "fileTooLarge");
  assert.equal(await prepareFileReplacement(matches, null, "aa\n🙂", "\r", 14, signal()), "fileTooLarge");
  assert.equal((await prepareFileReplacement(matches, null, "aa\n🙂", "\r", 15, signal())).count, 2);
  assert.deepEqual(await prepareFileReplacement(matches, 2, "aa", "\n", 1024, signal()),
    { from: 3, to: 5, insert: "aa", count: 0 });
});

test("a full-sized dense file counts all matches and returns control while scanning", async () => {
  const source = "aa ".repeat(349525) + "a";
  const result = find(source, "aa");
  let completed = false;
  void result.then(() => { completed = true; });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(completed, false);
  const matches = await result;
  assert.equal(source.length, 1024 * 1024);
  assert.equal(matches.ranges.length / 2, 349525);
  const replacement = await prepareFileReplacement(matches, null, "x", "\n", 1024 * 1024, signal());
  assert.equal(replacement.count, 349525);
  assert.equal(replacement.insert, "x ".repeat(349524) + "x");
  const cancelled = new AbortController();
  const pending = find(source, "a", {}, cancelled.signal);
  cancelled.abort();
  assert((await pending).ranges.length < 349525 * 2);
});
