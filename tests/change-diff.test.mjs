import assert from "node:assert/strict";
import test from "node:test";
import { patchRows } from "../src/changes-notes.ts";
import { compareRows } from "../src/change-diff.ts";

const compare = (body) => compareRows(patchRows("@@ -1 +1 @@\n" + body));

test("pairs replacements within each change, keeping both sides and no-newline diagnostics", () => {
  const { pairs, starts } = compare("-old\n-other\n+new\n same\n-add\n\\ No newline at end of file\n+plus\n\\ No newline at end of file\n@@ -8 +7 @@\n+last\n-cut");
  assert.deepEqual(pairs, [[0], [1, 3], [2, undefined], [4, 4], [5, 7], [6, 8], [9], [undefined, 10], [11]]);
  assert.deepEqual(starts, [1, 5, 10]);
});

test("word highlights keep shared islands and preserve Korean, spaces, punctuation and CR", () => {
  const { words } = compare("-let 이름 = 'old value' + 2;\r\n+let 주민 = 'new value' + 3;\r\n");
  assert.deepEqual(words.get(1), ["let ", "이름", " = '", "old", " value' + ", "2", ";\r"]);
  assert.deepEqual(words.get(2), ["let ", "주민", " = '", "new", " value' + ", "3", ";\r"]);
  assert.deepEqual(compare("-abc\n+abc!\n").words.get(2), ["abc", "!"]);
});

test("bound work on long lines, dense replacements and repeated blocks without dropping rows", () => {
  const long = "a".repeat(600);
  assert.equal(compare(`-${long}\n+${long}b\n`).words.size, 0);
  const dense = "a ".repeat(60);
  assert.equal(compare(`-${dense}1\n+${dense}2\n`).words.size, 0);
  const large = compare("-first line\n+second line\n same\n".repeat(260));
  assert.equal(large.pairs.length, 521);
  assert.equal(large.words.size, 256);
});

import { ReadFiles } from "../src/change-read.ts";

test("marks survive reopening, isolate scopes and checkouts, and expire on changes even off screen", () => {
  const storage = new Map();
  globalThis.localStorage = { getItem: (key) => storage.get(key), setItem: (key, value) => storage.set(key, value) };
  const file = { path: "작업.ts", version: "a" };
  const marks = new ReadFiles();
  marks.toggle("one", "all", file);
  const reopened = new ReadFiles();
  assert(reopened.has("one", "all", file));
  assert(!reopened.has("one", "pending", file));
  assert(!reopened.has("two", "all", file));
  reopened.refresh("one", "all", [], true);
  assert(reopened.has("one", "all", file));
  reopened.refresh("one", "all", [{ ...file, version: "b" }], false);
  assert(!new ReadFiles().has("one", "all", file));
  reopened.toggle("one", "all", file);
  reopened.refresh("one", "all", [], false);
  assert(!new ReadFiles().has("one", "all", file));
  for (let i = 0; i < 400; i++) reopened.toggle("one", "all", { path: "x".repeat(300) + i, version: "v" });
  assert([...storage.values()][0].length <= 32768);
  assert(new ReadFiles().has("one", "all", { path: "x".repeat(300) + 399, version: "v" }));
  delete globalThis.localStorage;
});

test("marking works for this window if storage is blocked", () => {
  const marks = new ReadFiles();
  const file = { path: "a", version: "v" };
  marks.toggle("one", "pending", file);
  assert(marks.has("one", "pending", file));
  marks.toggle("one", "pending", file);
  assert(!marks.has("one", "pending", file));
});
