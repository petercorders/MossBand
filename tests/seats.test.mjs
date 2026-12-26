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
  assert.deepEqual(seats.get("app-12"), ["fish", 1, 0]);
});

test("the four kinds stay even inside one project and across projects", () => {
  let saved = [];
  for (let count = 1; count <= 24; count++) {
    saved = reserveSeats(saved, worktrees(count), true);
    const counts = spread(saved);
    assert(Math.max(...counts) - Math.min(...counts) <= 1);
  }
  const single = reserveSeats([], ["a", "b", "c"].flatMap((project) => worktrees(1, project)), true);
  assert.deepEqual(spread(single), [1, 1, 1, 0]);
});

test("the fifth resident of each kind opens the clearing next door and leaves the first four in place", () => {
  const sixteen = reserveSeats([], worktrees(16), true);
  assert.deepEqual(spread(sixteen), [4, 4, 4, 4]);
  assert.equal(new Set(sixteen.map(({ site }) => site)).size, 4);
  let saved = sixteen;
  for (const [index, kind] of workKinds.entries()) {
    const next = reserveSeats(saved, worktrees(17 + index), true);
    for (const [id, seat] of byId(saved)) assert.deepEqual(byId(next).get(id), seat);
    const [, site] = byId(sixteen).get(`app-${index}`);
    const taken = new Set(saved.map((entry) => entry.site));
    const [actualKind, nextSite, nextSeat] = byId(next).get(`app-${16 + index}`);
    assert.deepEqual([actualKind, nextSeat], [kind, 0]);
    for (let near = kind === "fish" ? 1 : 0; near < site + Math.abs(nextSite - site); near++) {
      if (Math.abs(near - site) < Math.abs(nextSite - site)) assert(taken.has(near));
    }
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
  const rooms = worktrees(16);
  const saved = reserveSeats([], rooms, true);
  for (const state of ["exited", "unknown"]) {
    assert.deepEqual(reserveSeats(saved, withState(rooms, "app-3", state), true), saved);
  }
  // The newcomer comes first, so it would take the seat if an exit gave it up.
  const seventeen = [...worktrees(1, "app", 16), ...withState(rooms, "app-4", "exited")];
  const grown = reserveSeats(saved, seventeen, true);
  assert.equal(byId(grown).get("app-16")[2], 0);
  assert.notEqual(byId(grown).get("app-16")[1], byId(grown).get("app-4")[1]);
  assert.deepEqual(reserveSeats(grown, withState(seventeen, "app-4", "running"), true), grown);
});

test("seats survive an app restart, even when PTYs restart in reverse order", () => {
  const saved = reserveSeats([], worktrees(5), true);
  const reloaded = parseReservations(JSON.stringify(saved));
  assert.deepEqual(reserveSeats(reloaded, worktrees(5).toReversed(), true), saved);
  const idle = worktrees(5, "app", 0, "idle");
  assert.deepEqual(reserveSeats(reloaded, idle, true), saved);
  assert.deepEqual(reserveSeats(reloaded, idle, false), saved);
  for (const { id } of idle.toReversed()) {
    assert.deepEqual(reserveSeats(reloaded, withState(idle, id, "running"), true), saved);
  }
});

test("new fishing seats never move a reservation from the three original activities", () => {
  const old = ["chop", "haul", "water"].map((kind, seat) => ({
    id: `app-${seat}`, project: "app", kind, site: seat * 2, seat: 0,
  }));
  const reloaded = parseReservations(JSON.stringify(old));
  const next = reserveSeats(reloaded, worktrees(4), true);
  for (const [id, seat] of byId(old)) assert.deepEqual(byId(next).get(id), seat);
  assert.deepEqual(byId(next).get("app-3"), ["fish", 1, 0]);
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
