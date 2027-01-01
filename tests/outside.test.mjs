import assert from "node:assert/strict";
import test from "node:test";
import { folderName, OutsideNumbers, OutsideWatch, shortFolder } from "../src/outside.ts";
import { isOutside, outsideSeat, reserveOutsideSeats, reserveSeats, reserveSessionSeats, seatsPerSite } from "../src/seats.ts";

const agent = (id, folder = "/work/recipes") => ({ id, agent: "codex", folder, started: 1 });
const turn = () => new Promise((ok) => setTimeout(ok, 0));

// A question stays open until the test answers it.
function watched(test, paused = () => false, interval = 1e6) {
  const asked = [];
  const shown = [];
  let over = false;
  const watch = new OutsideWatch(() => new Promise((ok, fail) => asked.push({ ok, fail })),
    () => shown.push(watch.agents.map(({ id }) => id)), () => over || paused(), interval);
  // Its timer would keep the test program running.
  test.after(() => { over = true; watch.refresh(); });
  return { watch, asked, shown };
}

test("one question at a time, and an old answer never shows", async (test) => {
  const { watch, asked, shown } = watched(test);
  watch.refresh();
  watch.refresh();
  watch.refresh();
  assert.equal(asked.length, 1);
  asked[0].ok([agent("old")]);
  await turn();
  assert.equal(asked.length, 2, "asked once more for all of them");
  assert.deepEqual(shown, []);
  asked[1].ok([agent("new")]);
  await turn();
  assert.deepEqual(shown, [["new"]]);
  assert.equal(asked.length, 2);
  watch.refresh();
  asked[2].ok([agent("new")]);
  await turn();
  assert.equal(shown.length, 1, "nothing changed");
  watch.refresh();
  asked[3].fail(new Error("lost"));
  await turn();
  assert.deepEqual(watch.agents.map(({ id }) => id), ["new"], "a failed answer says nothing about them");
});

test("a hidden window asks nothing and asks again when it is seen", async (test) => {
  let hidden = false;
  const { watch, asked, shown } = watched(test, () => hidden, 1);
  watch.refresh();
  hidden = true;
  asked[0].ok([]);
  await new Promise((ok) => setTimeout(ok, 20));
  watch.refresh();
  assert.equal(asked.length, 1);
  hidden = false;
  watch.refresh();
  assert.equal(asked.length, 2);
  // Hidden and seen again while the answer is late.
  hidden = true;
  watch.refresh();
  hidden = false;
  watch.refresh();
  asked[1].ok([agent("old")]);
  await turn();
  assert.deepEqual(shown, []);
  assert.equal(asked.length, 3);
});

test("a folder belongs to the closest workspace around it", () => {
  const places = [{ id: "w0", path: "/work/app" }, { id: "w1", path: "/work/app/trees/one" }];
  const groups = new OutsideNumbers().group([agent("a", "/work/app/src"), agent("b", "/work/app/trees/one/src"),
    agent("c", "/work/application"), agent("d", "/work/app")], places);
  assert.deepEqual(groups.map(({ key, agents }) => [key, agents.map(({ agent }) => agent.id)]),
    [["w0", ["a", "d"]], ["w1", ["b"]], ["/work/application", ["c"]]]);
  assert.equal(folderName("/work/recipes/"), "recipes");
  assert.equal(folderName("/"), "/");
});

test("a number stays with its agent when others leave", () => {
  const numbers = new OutsideNumbers();
  const of = (...ids) => numbers.group(ids.map((id) => agent(id)), [])[0].agents.map(({ agent, number }) => [agent.id, number]);
  assert.deepEqual(of("a", "b", "c"), [["a", 1], ["b", 2], ["c", 3]]);
  assert.deepEqual(of("b", "c"), [["b", 2], ["c", 3]]);
  assert.deepEqual(of("b", "c", "d"), [["b", 2], ["c", 3], ["d", 1]]);
});

const ids = (count, from = 0) => Array.from({ length: count }, (_, i) => outsideSeat(String(i + from)));
const at = (seats, id) => seats.find((seat) => seat.id === id);
const site = (seats, id) => at(seats, id).site;

test("five in one folder share a worksite and the fifth starts another one beside it", () => {
  const own = reserveSeats([], [{ id: "w0", project: "p0", state: "running" }], true);
  const five = ids(5);
  const seats = reserveOutsideSeats(own, [{ key: "/work/recipes", ids: five }]);
  const first = site(seats, five[0]);
  assert.notEqual(first, site(seats, "w0"), "a place of its own");
  assert.deepEqual(five.map((id) => site(seats, id) - first).map(Math.abs), [0, 0, 0, 0, 1]);
  assert.equal(new Set(five.map((id) => at(seats, id).kind)).size, 1);
  assert.equal(new Set(seats.map(({ site, seat }) => `${site}/${seat}`)).size, 6);
  // One leaves and another one comes. Nobody else moves, and own seats never depend on them.
  const next = reserveOutsideSeats(seats, [{ key: "/work/recipes", ids: [...five.slice(1), outsideSeat("9")] }]);
  for (const id of five.slice(1)) assert.deepEqual(at(next, id), at(seats, id));
  assert.equal(at(next, five[0]), undefined);
  assert.deepEqual(reserveOutsideSeats(next, []), own);
});

test("they sit with the sessions of a workspace, whoever came first", () => {
  const room = { id: "w0", project: "p0", state: "running" };
  const own = reserveSessionSeats(reserveSeats([], [room], true), "w0", ["w0.1"]);
  const guests = ids(3);
  const joined = reserveOutsideSeats(own, [{ key: "w0", ids: guests }]);
  assert.deepEqual(guests.map((id) => site(joined, id) - site(own, "w0")).map(Math.abs), [0, 0, 1]);
  // The workspace starts its first session after them.
  const before = reserveOutsideSeats([], [{ key: "w0", ids: guests }]);
  const after = reserveSeats(before, [room], true);
  assert.equal(site(after, "w0"), site(before, guests[0]));
  assert.equal(at(after, "w0").project, "p0");
  assert.equal(at(after, "w0").seat, seatsPerSite - 1);
  assert.deepEqual(after.filter(({ id }) => isOutside(id)), before);
  // A folder that is added later keeps its residents where they are.
  const unknown = reserveOutsideSeats([], [{ key: "/work/recipes", ids: guests }]);
  const added = reserveOutsideSeats(unknown, [{ key: "w0", ids: guests }]);
  assert.deepEqual(added.map(({ id, site, seat }) => [id, site, seat]), unknown.map(({ id, site, seat }) => [id, site, seat]));
  assert.equal(site(reserveSeats(added, [room], true), "w0"), site(unknown, guests[0]));
});

test("the folders of Windows are read like any other", () => {
  assert.equal(folderName("C:\\work\\recipes"), "recipes");
  assert.equal(shortFolder("C:\\Users\\me\\recipes"), "me\\recipes");
  assert.equal(shortFolder("/home/me/recipes"), "me/recipes");
  // Elsewhere a backslash is part of a name.
  assert.equal(folderName("/home/me/a\\b"), "a\\b");
  const places = [{ id: "one", path: "C:\\work\\recipes" }, { id: "root", path: "D:\\" }];
  const at = (folder) => ({ id: folder, agent: "Codex", folder, started: 1 });
  const groups = new OutsideNumbers().group(
    [at("C:\\work\\recipes\\src"), at("C:\\work\\recipes-old"), at("D:\\notes")], places);
  assert.deepEqual(groups.map(({ key }) => key), ["one", "C:\\work\\recipes-old", "root"]);
});
