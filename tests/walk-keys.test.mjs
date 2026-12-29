import assert from "node:assert/strict";
import { test } from "node:test";

test("only keys pressed in the forest can repeat there", async () => {
  const handlers = new EventTarget();
  const map = Object.assign(new EventTarget(), {
    hidden: false,
    focus: () => { document.activeElement = map; },
    toggleAttribute: (_name, force) => force,
    removeAttribute: () => {},
  });
  const editor = new EventTarget();
  const terminal = new EventTarget();
  for (const element of [map, editor, terminal]) element.matches = () => false;
  globalThis.window = new EventTarget();
  globalThis.document = Object.assign(handlers, {
    activeElement: map,
    getElementById: (id) => id === "map" ? map : { hidden: false },
    querySelector: () => null,
  });
  const { watchWalkKeys } = await import("../src/walk-keys.ts");
  const moves = [];
  watchWalkKeys((...args) => moves.push(args), () => false);
  const press = (key, repeat = false, type = "keydown") => {
    const event = new Event(type, { cancelable: true });
    Object.defineProperties(event, {
      key: { value: key }, repeat: { value: repeat }, target: { value: document.activeElement },
    });
    document.dispatchEvent(event);
    return event.defaultPrevented;
  };
  const release = (key) => press(key, false, "keyup");
  const right = [{ x: 1, z: 0 }, "press"];
  for (const elsewhere of [terminal, editor]) {
    document.activeElement = elsewhere;
    assert.equal(press("ArrowRight"), false);
    document.activeElement = map;
    assert.equal(press("ArrowRight", true), true, "do not scroll the forest either");
    assert.deepEqual(moves, []);
    release("ArrowRight");
  }

  press("ArrowRight");
  press("ArrowRight", true);
  press("ArrowUp");
  assert.deepEqual(moves.splice(0), [right, [{ x: 1, z: 0 }, "repeat"], [{ x: 1, z: -1 }, "press"]]);
  release("ArrowUp");
  assert.deepEqual(moves.splice(0), [[{ x: 1, z: 0 }, "release"]]);
  for (const target of [map, window]) {
    target.dispatchEvent(new Event("blur"));
    assert.deepEqual(moves.splice(0), [[undefined, "release"]]);
    press("ArrowRight", true);
    assert.deepEqual(moves, []);
    release("ArrowRight");
    press("ArrowRight");
    assert.deepEqual(moves.splice(0), [right]);
  }
});
