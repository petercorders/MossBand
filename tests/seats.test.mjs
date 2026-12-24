import assert from "node:assert/strict";
import test from "node:test";
import { parseReservations, reserveSeats, seatsPerSite } from "../src/seats.ts";

const worktrees = (count, project = "app", first = 0) =>
  Array.from({ length: count }, (_, index) => ({ id: `${project}-${first + index}`, project }));
const place = ({ kind, site, seat }) => [kind, site, seat];
const byId = (reservations) => new Map(reservations.map((entry) => [entry.id, place(entry)]));

test("the fifth worktree opens a site of the same kind next door and leaves the first four in place", () => {
  let saved = [];
  for (let count = 1; count <= 4; count++) {
    saved = reserveSeats(saved, worktrees(count), true);
    assert.deepEqual(saved.map(place), Array.from({ length: count }, (_, seat) => ["chop", 0, seat]));
  }
  const five = reserveSeats(saved, worktrees(5), true);
  assert.deepEqual(five.slice(0, 4), saved);
  assert.deepEqual(place(five[4]), ["chop", 1, 0]);
});

test("no site exceeds four and no seat moves while many projects grow in turn", () => {
  let saved = [];
  let all = [];
  for (let round = 0; round < 60; round++) {
    all = [...all, ...worktrees(1, `project-${round % 5}`, round)];
    const next = reserveSeats(saved, all.toReversed(), true);
    const places = byId(next);
    for (const [id, seat] of byId(saved)) assert.deepEqual(places.get(id), seat);
    saved = next;
    const sites = Map.groupBy(saved, ({ site }) => site);
    for (const entries of sites.values()) {
      assert(entries.length <= seatsPerSite);
      assert.equal(new Set(entries.map(({ kind }) => kind)).size, 1);
      assert.equal(new Set(entries.map(({ seat }) => seat)).size, entries.length);
    }
  }
  assert.equal(saved.length, 60);
});

test("a second kind leaves room for the first kind to grow beside itself", () => {
  const start = [...worktrees(4), ...worktrees(1, "site")];
  const saved = reserveSeats([], start, true);
  assert.deepEqual(byId(saved).get("site-0"), ["haul", 2, 0]);
  const grown = byId(reserveSeats(saved, [...start, ...worktrees(1, "app", 4)], true));
  assert.deepEqual(grown.get("app-4"), ["chop", 1, 0]);
  assert.deepEqual(grown.get("site-0"), ["haul", 2, 0]);
});

test("a removed worktree frees only its own seat, and the next one of that project uses it", () => {
  const saved = reserveSeats([], worktrees(6), true);
  const left = worktrees(6).filter(({ id }) => id !== "app-1");
  const after = reserveSeats(saved, left, true);
  assert.deepEqual(after, saved.filter(({ id }) => id !== "app-1"));
  const reused = byId(reserveSeats(after, [...left, ...worktrees(1, "app", 9)], true));
  assert.deepEqual(reused.get("app-9"), ["chop", 0, 1]);
  assert.deepEqual(reused.get("app-5"), ["chop", 1, 1]);
});

test("an incomplete snapshot keeps the seat of a worktree that could not be read", () => {
  const saved = reserveSeats([], worktrees(4), true);
  const partial = reserveSeats(saved, [...worktrees(3), ...worktrees(1, "app", 7)], false);
  assert.deepEqual(byId(partial).get("app-3"), ["chop", 0, 3]);
  assert.deepEqual(byId(partial).get("app-7"), ["chop", 1, 0]);
});

test("saved seats survive a restart, and damaged entries cannot overfill or mix a site", () => {
  const saved = reserveSeats([], [...worktrees(5), ...worktrees(2, "site")], true);
  assert.deepEqual(parseReservations(JSON.stringify(saved)), saved);
  for (const broken of [null, "", "{", "{}", "7", "[null, 3, \"x\", {}]"]) {
    assert.deepEqual(parseReservations(broken), []);
  }
  const good = { id: "a", project: "p", kind: "chop", site: 0, seat: 0 };
  assert.deepEqual(parseReservations(JSON.stringify([
    good, { ...good, seat: 1 }, { ...good, id: "b" }, { ...good, id: "c", seat: 4 }, { ...good, id: "d", site: -1 },
    { ...good, id: "e", kind: "haul", seat: 1 }, { ...good, id: "f", kind: "dance", site: 2 },
  ])), [good]);
});
