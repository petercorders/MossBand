import assert from "node:assert/strict";
import test from "node:test";
import { anchorLines, lineMatch, patchRows, plainPrompt } from "../src/changes-notes.ts";

const patch = "@@ -7,3 +9,4 @@\n context\n-old\n+new\n+second\n tail\n\\ No newline at end of file\n";

test("a range retains old and new coordinates, code and nearby context", () => {
  const rows = patchRows(patch);
  const anchor = anchorLines(rows, 2, 4);
  assert.deepEqual(anchor.lines.map(({ old, next, text }) => [old, next, text]), [
    [8, null, "old"], [null, 10, "new"], [null, 11, "second"],
  ]);
  assert.equal(lineMatch(rows, anchor), 4);
  assert.equal(lineMatch(patchRows(patch.replace("+new\n", "+different\n")), anchor), -1);
  assert.equal(lineMatch(patchRows(patch.replace("+9,4", "+10,4")), anchor), -1);
  assert.equal(lineMatch(patchRows(`${patch}${patch}`), anchor), -1);
  assert.equal(lineMatch(patchRows(`${patch}@@ -40 +42 @@\n-else\n+elsewhere\n`), anchor), 4);
  assert.equal(lineMatch(patchRows(patch.replace(" context", " different context")), anchor), -1);
  assert.equal(anchorLines(patchRows(patch.split("+second")[0] + "+sec"), 2, 4), undefined);
});

test("a no-newline marker does not occupy a coordinate in a range", () => {
  const rows = patchRows("@@ -1 +1 @@\n-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file\n");
  const anchor = anchorLines(rows, 1, 3);
  assert.equal(lineMatch(rows, anchor), 3);
});

test("the preview preserves newlines and escapes terminal controls visibly", () => {
  assert.equal(plainPrompt("파일\r\n내용\r끝\u001b[201~\t\u0003\u009b\u202e"),
    "파일\n내용\n끝\\u001b[201~\\t\\u0003\\u009b\\u202e");
});
