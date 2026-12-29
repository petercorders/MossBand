import assert from "node:assert/strict";
import test from "node:test";
import { describeReservations, parseReservations, reserveSeats, seatsPerSite, workKinds } from "../src/seats.ts";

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

test("the kinds stay even inside one project and across projects", () => {
  let saved = [];
  for (let count = 1; count <= 24; count++) {
    saved = reserveSeats(saved, worktrees(count), true);
    const counts = spread(saved);
    assert(Math.max(...counts) - Math.min(...counts) <= 1);
  }
  const single = reserveSeats([], ["a", "b", "c"].flatMap((project) => worktrees(1, project)), true);
  assert.deepEqual(spread(single), [1, 1, 1, 0, 0, 0, 0, 0, 0, 0]);
});

test("the fifth resident of each kind opens the clearing next door and leaves the first four in place", () => {
  const count = workKinds.length * seatsPerSite;
  const full = reserveSeats([], worktrees(count), true);
  assert.deepEqual(spread(full), workKinds.map(() => seatsPerSite));
  assert.equal(new Set(full.map(({ site }) => site)).size, workKinds.length);
  let saved = full;
  for (const [index, kind] of workKinds.entries()) {
    const next = reserveSeats(saved, worktrees(count + 1 + index), true);
    for (const [id, seat] of byId(saved)) assert.deepEqual(byId(next).get(id), seat);
    const [, site] = byId(full).get(`app-${index}`);
    const taken = new Set(saved.map((entry) => entry.site));
    const [actualKind, nextSite, nextSeat] = byId(next).get(`app-${count + index}`);
    assert.deepEqual([actualKind, nextSeat], [kind, 0]);
    for (let near = kind === "fish" ? 1 : 0; near < site + Math.abs(nextSite - site); near++) {
      if (Math.abs(near - site) < Math.abs(nextSite - site)) assert(taken.has(near));
    }
    saved = next;
  }
  assertSites(saved);
});

test("the fifth resident of a new craft takes the nearer clearing on the other side", () => {
  for (const kind of ["beekeeping", "pottery"]) {
    const crew = worktrees(4, "crew").map(({ id, project }, seat) => ({ id, project, kind, site: 2, seat }));
    const neighbors = workKinds.filter((other) => other !== kind).map((kind, index) => ({
      id: `neighbor-${index}`, project: "app", kind, site: 3 + index, seat: 0,
    }));
    const saved = [...crew, ...neighbors];
    const next = byId(reserveSeats(saved, [...saved, ...worktrees(1)].map((room) => ({ ...room, state: "running" })), true));
    assert.deepEqual(next.get("app-0"), [kind, 1, 0]);
    for (const [id, seat] of byId(saved)) assert.deepEqual(next.get(id), seat);
  }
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
  assert.notDeepEqual(byId(grown).get("app-16"), byId(grown).get("app-4"));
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

const known = ["chop", "haul", "water", "fish"];

// Sixteen residents of a forest that only knew four kinds of work.
const oldForest = () => known.flatMap((kind, place) => Array.from({ length: seatsPerSite }, (_, seat) => ({
  id: `app-${place + 4 * seat}`, project: "app", kind, site: [0, 2, 4, 1][place], seat,
}))).sort((a, b) => a.site - b.site || a.seat - b.seat);

test("newcomers to an older forest take up new work without moving anyone already there", () => {
  const old = oldForest();
  const json = JSON.stringify(old);
  const reloaded = parseReservations(json);
  assert.equal(describeReservations(reserveSeats(reloaded, worktrees(16), true)).seats, json);
  const next = reserveSeats(reloaded, worktrees(40), true);
  for (const [id, seat] of byId(old)) assert.deepEqual(byId(next).get(id), seat);
  assert.deepEqual(spread(next), workKinds.map(() => 4));
  assert.deepEqual([16, 17, 18, 19, 20, 21].map((index) => byId(next).get(`app-${index}`)),
    [["gather", 6, 0], ["cook", 8, 0], ["mushroom", 10, 0], ["basket", 12, 0], ["beekeeping", 14, 0], ["pottery", 16, 0]]);
  assertSites(next);
});

test("an older version finds every seat, and the new work is still there after it", () => {
  const rooms = worktrees(48);
  const reservations = reserveSeats([], rooms, true);
  const { seats, notes, craftNotes, groveNotes } = describeReservations(reservations);
  // That version drops every entry of a kind it does not know.
  const older = JSON.parse(seats).filter(({ kind }) => known.includes(kind));
  assert.deepEqual(older.map(({ id, site, seat }) => [id, site, seat]), reservations.map(({ id, site, seat }) => [id, site, seat]));
  assert.deepEqual(parseReservations(seats, notes, craftNotes, groveNotes), reservations);
  // Without the notes nobody moves either, only the work differs.
  assertSites(parseReservations(seats));
  assert.equal(parseReservations(seats).length, 48);

  // Meanwhile it seats somebody beside the cooks, and one of the cooks leaves.
  const cooks = reservations.filter(({ kind }) => kind === "cook");
  const open = Map.groupBy(cooks, ({ site }) => site).values().find((entries) => entries.length < seatsPerSite);
  const { site, project } = open[0];
  const kind = older.find((entry) => entry.site === site).kind;
  const left = cooks.find((entry) => entry.site !== site);
  const changed = [...older.filter(({ id }) => id !== left.id), { id: "late", project, kind, site, seat: 3 }];
  const back = parseReservations(JSON.stringify(changed), notes, craftNotes, groveNotes);
  assertSites(back);
  assert.deepEqual(byId(back).get("late"), ["cook", site, 3]);
  for (const [id, seat] of byId(back)) if (id !== "late") assert.deepEqual(seat, byId(reservations).get(id));

  // A site it gave to somebody else belongs to them.
  const other = [{ id: "new", project, kind, site, seat: 0 }];
  assert.deepEqual(parseReservations(JSON.stringify(other), notes), other);
});

test("a version that rewrites berry and cooking notes keeps new work and recognizes its stand-ins", () => {
  const saved = [
    { id: "berries", project: "fern", kind: "gather", site: 5, seat: 0 },
    { id: "mist", project: "fern", kind: "mushroom", site: 6, seat: 0 },
    { id: "pick", project: "fern", kind: "mushroom", site: 6, seat: 2 },
    { id: "weave", project: "fern", kind: "basket", site: 7, seat: 0 },
  ];
  const { seats, notes, craftNotes } = describeReservations(saved);
  assert.deepEqual(JSON.parse(notes).map(({ kind }) => kind), ["gather"]);
  const older = JSON.parse(seats);
  assert.deepEqual(older.map(({ kind }) => kind), ["water", "water", "water", "haul"]);

  // The previous release drops one resident, adds a neighbor and gives the vacant basket site to a new crew.
  const changed = older.filter(({ id }) => id === "pick");
  const neighbor = { ...older[1], id: "neighbor", seat: 1 };
  const reused = { ...older[3], id: "reuse" };
  assert.deepEqual(parseReservations(JSON.stringify([neighbor, ...changed, reused]), "[]", craftNotes), [
    { ...neighbor, kind: "mushroom" }, saved[2], reused,
  ]);
  assert.deepEqual(parseReservations(seats, notes, craftNotes), saved);
});

test("an eight-kind save can rewrite both older note lists without losing the hives or kiln", () => {
  const saved = [
    { id: "beekeeper", project: "elm", kind: "beekeeping", site: 3, seat: 1 },
    { id: "potter", project: "elm", kind: "pottery", site: 5, seat: 2 },
  ];
  const { seats, groveNotes } = describeReservations(saved);
  const [hive, kiln] = JSON.parse(seats);
  assert.deepEqual([hive.kind, kiln.kind], ["water", "chop"]);
  const neighbor = { ...hive, id: "new", seat: 0 };
  const reused = { ...kiln, id: "other" };
  assert.deepEqual(parseReservations(seats, "[]", "[]", groveNotes), saved);
  assert.deepEqual(parseReservations(JSON.stringify([neighbor, hive, reused]), "[]", "[]", groveNotes),
    [{ ...neighbor, kind: "beekeeping" }, saved[0], reused]);
});

test("damaged notes change nothing", () => {
  const { seats } = describeReservations(reserveSeats([], worktrees(12), true));
  const plain = parseReservations(seats);
  const [{ id, site }] = plain.filter(({ kind }) => kind === "chop");
  for (const broken of [null, "", "{", "{}", "[null, 3, {}]", JSON.stringify([
    { id, site, kind: "dance" }, { id, site, kind: "toString" }, { id, site, kind: "haul" }, { id, site, kind: "gather" },
    { id, site: site + 1, kind: "cook" }, { id: "nobody", site, kind: "cook" },
  ])]) assert.deepEqual(parseReservations(seats, broken), plain);
});

test("a removed worktree frees only its own seat, and the next resident of that kind uses it", () => {
  const rooms = worktrees(20);
  const saved = reserveSeats([], rooms, true);
  const left = rooms.filter(({ id }) => id !== "app-1");
  const after = reserveSeats(saved, left, true);
  assert.deepEqual(after, saved.filter(({ id }) => id !== "app-1"));
  const reused = byId(reserveSeats(after, [...left, ...worktrees(1, "app", 20)], true));
  assert.deepEqual(reused.get("app-20"), byId(saved).get("app-1"));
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
