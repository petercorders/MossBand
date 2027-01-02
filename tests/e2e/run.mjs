// Runs every scenario, or the ones named as arguments.
import assert from "node:assert/strict";
import * as access from "./access.mjs";
import * as assignment from "./assignment.mjs";
import * as attention from "./attention.mjs";
import * as changes from "./changes.mjs";
import * as create from "./create.mjs";
import * as daylight from "./daylight.mjs";
import * as display from "./display.mjs";
import * as dressingRoom from "./dressing-room.mjs";
import * as editor from "./editor.mjs";
import * as editorFind from "./editor-find.mjs";
import * as editorLanguages from "./editor-languages.mjs";
import * as editorPreview from "./editor-preview.mjs";
import * as forestAudio from "./forest-audio.mjs";
import * as forestNews from "./forest-news.mjs";
import * as forestNotebook from "./forest-notebook.mjs";
import * as garden from "./garden.mjs";
import * as hidden from "./hidden.mjs";
import * as information from "./information.mjs";
import * as keyboard from "./keyboard.mjs";
import * as language from "./language.mjs";
import * as layout from "./layout.mjs";
import * as lowered from "./lowered.mjs";
import * as many from "./many.mjs";
import * as narrow from "./narrow.mjs";
import * as nudge from "./nudge.mjs";
import { alone, close, launch } from "./harness.mjs";
import * as output from "./output.mjs";
import * as pace from "./pace.mjs";
import * as strength from "./strength.mjs";
import * as outside from "./outside.mjs";
import * as projects from "./projects.mjs";
import * as quit from "./quit.mjs";
import * as remove from "./remove.mjs";
import * as residentColors from "./resident-colors.mjs";
import * as restore from "./restore.mjs";
import * as resume from "./resume.mjs";
import * as search from "./search.mjs";
import * as season from "./season.mjs";
import * as sessions from "./sessions.mjs";
import { sessionResidentsEnglish, sessionResidentsKorean, sessionResidentsGrowEnglish, sessionResidentsGrowKorean,
  sessionResidentsKeepSeatsEnglish, sessionResidentsKeepSeatsKorean,
    sessionResidentsNamesEnglish, sessionResidentsNamesKorean, sessionResidentsAgeEnglish, sessionResidentsAgeKorean } from "./session-residents.mjs";
import * as setup from "./setup.mjs";
import * as stroll from "./stroll.mjs";
import * as terminal from "./terminal.mjs";
import * as terminalFind from "./terminal-find.mjs";
import * as update from "./update.mjs";
import * as walking from "./walking.mjs";
import * as wildlife from "./wildlife.mjs";
import * as workRoles from "./work-roles.mjs";
import * as weather from "./weather.mjs";

const scenarios = [
  access, assignment, attention, changes, create, daylight, display, editor, editorFind, editorLanguages,
  forestAudio, forestNews, forestNotebook, garden, hidden, information, keyboard, language, layout, lowered, many, narrow,
  nudge, output, outside, pace, projects, quit, remove, residentColors, restore, resume, search, season, sessions, strength,
  { sessionResidentsEnglish, sessionResidentsKorean, sessionResidentsGrowEnglish, sessionResidentsGrowKorean,
    sessionResidentsKeepSeatsEnglish, sessionResidentsKeepSeatsKorean,
    sessionResidentsNamesEnglish, sessionResidentsNamesKorean, sessionResidentsAgeEnglish, sessionResidentsAgeKorean },
  setup, stroll, terminal, terminalFind, walking, wildlife, workRoles, weather, dressingRoom, editorPreview, update,
].flatMap((suite) => Object.entries(suite));
const all = Object.fromEntries(scenarios);
const names = Object.keys(all);
assert.equal(names.length, scenarios.length, "Screen scenario names must be unique across suites");
const performanceTests = new Set(["evenFrames", "workDrawsOnlyWhatMoves"]);
assert([...performanceTests].every((name) => names.includes(name)), "Unknown performance scenario");
const shardCount = 7;
// Move the longest Ubuntu scenarios onto shards with room in their measured runtimes.
const preferredShards = new Map([
  ["editorAppearanceContrast", 2],
  ["editorLanguageSyntax", 0],
  ["seasonPictures", 1],
  ["signals", 2],
  ["notebookFirstCatchAndClear", 6],
  ["gardenKeyboardToNotebook", 3],
  ["strollWorksiteDisappears", 4],
  ["wildlifeYieldsToWait", 6],
]);
const shards = Array.from({ length: shardCount }, () => []);
for (const [index, name] of names.entries()) {
  const shard = preferredShards.get(name) ?? index % shardCount;
  shards[shard].push(name);
}
assert(shards.every((group) => group.length > 0), "Empty screen-test shard");
assert.deepEqual(shards.flat().sort(), names.slice().sort(), "Screen-test shards must cover every scenario exactly once");

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === "--check-shards") {
  console.log(`${names.length} screen scenarios across ${shards.map((group) => group.length).join(" + ")} jobs`);
  process.exit(0);
}
if (args.length === 1 && args[0] === "--shard-matrix") {
  console.log(JSON.stringify(shards.map((_, index) => index + 1)));
  process.exit(0);
}
let selected = args.length ? args : names;
const hosted = args[0] === "--ci-shard";
if (args.length === 1 && args[0] === "--performance") selected = [...performanceTests];
if (args[0] === "--shard" || hosted) {
  const shard = Number(args[1]);
  if (args.length !== 2 || !Number.isInteger(shard) || shard < 1 || shard > shardCount) {
    throw new Error(`Use ${args[0]} with a job number from 1 to ${shardCount}`);
  }
  selected = shards[shard - 1];
  console.log(`Screen-test shard ${shard}/${shardCount} (${selected.length} scenarios)`);
}
assert(selected.length > 0, "No screen scenarios selected");
for (const name of selected) if (!Object.hasOwn(all, name)) throw new Error(`Unknown scenario: ${name}`);
const jobs = Number(process.env.MOSSBAND_E2E_JOBS ?? 3);
assert(Number.isInteger(jobs) && jobs > 0, "MOSSBAND_E2E_JOBS must be a positive integer");
let failed = 0;
async function run(names, jobs) {
  const left = [...names];
  await Promise.all(Array.from({ length: Math.min(jobs, left.length) }, async () => {
    for (let name; (name = left.shift());) {
      const began = performance.now();
      try {
        await alone(all[name]);
        console.log("ok  ", name, `(${((performance.now() - began) / 1000).toFixed(2)}s)`);
      } catch (error) {
        failed++;
        console.log("FAIL", name, error.stack);
      }
    }
  }));
}
try {
  await launch({ reportRenderer: hosted || process.env.MOSSBAND_E2E_REPORT_GPU === "1" });
  await run(selected.filter((name) => !performanceTests.has(name)), jobs);
  // Wall-clock measurements need the browser to themselves.
  await run(selected.filter((name) => performanceTests.has(name)), 1);
} finally {
  await close();
}
if (failed) process.exitCode = 1;
