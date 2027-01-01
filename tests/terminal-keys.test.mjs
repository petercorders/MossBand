import assert from "node:assert/strict";
import { test } from "node:test";
import { clipboardKey } from "../src/terminal-keys.ts";

const key = (keyCode, more = {}) =>
  ({ type: "keydown", keyCode, ctrlKey: true, shiftKey: false, altKey: false, metaKey: false, ...more });
const C = 67;
const V = 86;

test("only Windows gives Ctrl+C and Ctrl+V to the clipboard", () => {
  assert.equal(clipboardKey(key(C), true, true), "copy");
  assert.equal(clipboardKey(key(C), true, false), undefined, "Ctrl+C without a selection interrupts");
  assert.equal(clipboardKey(key(V), true, false), "paste");
  assert.equal(clipboardKey(key(V), true, true), "paste");
  assert.equal(clipboardKey(key(C), false, true), undefined);
  assert.equal(clipboardKey(key(V), false, false), undefined);
});

test("other keys stay with the terminal", () => {
  for (const event of [
    key(C, { ctrlKey: false }), key(V, { ctrlKey: false }), key(V, { altKey: true }), key(C, { shiftKey: true }),
    key(V, { metaKey: true }), key(V, { type: "keyup" }), key(C, { type: "keypress" }), key(88),
  ]) assert.equal(clipboardKey(event, true, true), undefined, JSON.stringify(event));
});
