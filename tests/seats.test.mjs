import assert from "node:assert/strict";
import test from "node:test";
import { parseReservations, reserveSeats, seatsPerSite, workKinds } from "../src/seats.ts";

const worktrees = (count, project = "app", first = 0, state = "running") =>
  Array.from({ length: count }, (_, index) => ({ id: `${project}-${first + index}`, project, state }));
const place = ({ kind, site, seat }) => [kind, site, seat];
const byId = (reservations) => new Map(reservations.map((entry) => [entry.id, place(entry)]));
const spread = (reservations) => workKinds.map((kind) => reservations.filter((entry) => entry.kind === kind).length);
const withState = (rooms, id, state) => rooms.map((room) => room.id === id ? { ...room, state } : room);

function assertSites(reservations) {
  for (const entries of Map.groupBy(reservations, ({ site }) => site).values()) {
    assert(entries.length <= seatsPerSite);
    assert.equal(new Set(entries.map(({ kind }) => kind)).size, 1);
    assert.equal(new Set(entries.map(({ seat }) => seat)).size, entries.length);
  }
}

test("worktrees without a PTY take no seat, however many were registered first", () => {
  const idle = worktrees(9, "app", 0, "idle");
  assert.deepEqual(reserveSeats([], idle, true), []);
  const rooms = [...idle, ...worktrees(4, "app", 9)];
  const seats = byId(reserveSeats([], rooms, true));
  assert.deepEqual([...seats.keys()].sort(), ["app-10", "app-11", "app-12", "app-9"]);
  assert.deepEqual(seats.get("app-9"), ["chop", 0, 0]);
  assert.deepEqual(seats.get("app-12"), ["chop", 0, 1]);
});

test("the three kinds stay even inside one project and across projects", () => {
  let saved = [];
  for (let count = 1; count <= 24; count++) {
    saved = reserveSeats(saved, worktrees(count), true);
    const counts = spread(saved);
    assert(Math.max(...counts) - Math.min(...counts) <= 1);
  }
  const single = reserveSeats([], ["a", "b", "c"].flatMap((project) => worktrees(1, project)), true);
  assert.deepEqual(spread(single), [1, 1, 1]);
});

test("the fifth resident of each kind opens the clearing next door and leaves the first four in place", () => {
  const twelve = reserveSeats([], worktrees(12), true);
  assert.deepEqual(spread(twelve), [4, 4, 4]);
  assert.equal(new Set(twelve.map(({ site }) => site)).size, 3);
  let saved = twelve;
  for (const [index, kind] of workKinds.entries()) {
    const next = reserveSeats(saved, worktrees(13 + index), true);
    for (const [id, seat] of byId(saved)) assert.deepEqual(byId(next).get(id), seat);
    const [, site] = byId(twelve).get(`app-${index}`);
    assert.deepEqual(byId(next).get(`app-${12 + index}`), [kind, site + 1, 0]);
    saved = next;
  }
  assertSites(saved);
});

test("no site exceeds four and no seat moves while many projects grow in turn", () => {
  let saved = [];
  let all = [];
  for (let round = 0; round < 60; round++) {
    all = [...all, ...worktrees(1, `project-${round % 5}`, round), ...worktrees(1, "waiting", round, "idle")];
    const next = reserveSeats(saved, all.toReversed(), true);
    const places = byId(next);
    for (const [id, seat] of byId(saved)) assert.deepEqual(places.get(id), seat);
    saved = next;
    assertSites(saved);
  }
  assert.equal(saved.length, 60);
});

test("an exited resident keeps its seat, still counts, and restarts in the same place", () => {
  const rooms = worktrees(12);
  const saved = reserveSeats([], rooms, true);
  for (const state of ["exited", "unknown"]) {
    assert.deepEqual(reserveSeats(saved, withState(rooms, "app-3", state), true), saved);
  }
  // The newcomer comes first, so it would take the seat if an exit gave it up.
  const thirteen = [...worktrees(1, "app", 12), ...withState(rooms, "app-3", "exited")];
  const grown = reserveSeats(saved, thirteen, true);
  assert.deepEqual(byId(grown).get("app-12"), ["chop", 1, 0]);
  assert.deepEqual(reserveSeats(grown, withState(thirteen, "app-3", "running"), true), grown);
});

test("seats survive a page reload, and are given up once the app has no PTY for them", () => {
  const saved = reserveSeats([], worktrees(5), true);
  const reloaded = parseReservations(JSON.stringify(saved));
  assert.deepEqual(reserveSeats(reloaded, worktrees(5).toReversed(), true), saved);
  assert.deepEqual(reserveSeats(reloaded, worktrees(5, "app", 0, "idle"), true), []);
  assert.deepEqual(reserveSeats(reloaded, worktrees(5, "app", 0, "idle"), false), []);
});

test("a removed worktree frees only its own seat, and the next resident of that kind uses it", () => {
  const rooms = worktrees(6);
  const saved = reserveSeats([], rooms, true);
  const left = rooms.filter(({ id }) => id !== "app-1");
  const after = reserveSeats(saved, left, true);
  assert.deepEqual(after, saved.filter(({ id }) => id !== "app-1"));
  const reused = byId(reserveSeats(after, [...left, ...worktrees(1, "app", 9)], true));
  assert.deepEqual(reused.get("app-9"), byId(saved).get("app-1"));
});

test("an incomplete snapshot keeps the seat of a worktree that could not be read", () => {
  const saved = reserveSeats([], worktrees(4), true);
  const partial = reserveSeats(saved, [...worktrees(3), ...worktrees(1, "app", 7)], false);
  assert.deepEqual(byId(partial).get("app-3"), byId(saved).get("app-3"));
  assert.equal(partial.length, 5);
  assertSites(partial);
});

test("damaged saved entries cannot overfill or mix a site", () => {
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
