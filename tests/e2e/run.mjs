// Runs every scenario, or the ones named as arguments.
import * as access from "./access.mjs";
import * as assignment from "./assignment.mjs";
import * as attention from "./attention.mjs";
import * as changes from "./changes.mjs";
import * as create from "./create.mjs";
import * as daylight from "./daylight.mjs";
import * as display from "./display.mjs";
import * as editor from "./editor.mjs";
import * as editorFind from "./editor-find.mjs";
import * as editorLanguages from "./editor-languages.mjs";
import * as forestAudio from "./forest-audio.mjs";
import * as forestNews from "./forest-news.mjs";
import * as hidden from "./hidden.mjs";
import * as information from "./information.mjs";
import * as keyboard from "./keyboard.mjs";
import * as language from "./language.mjs";
import * as layout from "./layout.mjs";
import * as lowered from "./lowered.mjs";
import * as many from "./many.mjs";
import * as narrow from "./narrow.mjs";
import * as nudge from "./nudge.mjs";
import { alone, close } from "./harness.mjs";
import * as output from "./output.mjs";
import * as projects from "./projects.mjs";
import * as quit from "./quit.mjs";
import * as remove from "./remove.mjs";
import * as residentColors from "./resident-colors.mjs";
import * as restore from "./restore.mjs";
import * as resume from "./resume.mjs";
import * as search from "./search.mjs";
import * as season from "./season.mjs";
import * as sessions from "./sessions.mjs";
import * as setup from "./setup.mjs";
import * as stroll from "./stroll.mjs";
import * as terminal from "./terminal.mjs";
import * as walking from "./walking.mjs";
import * as wildlife from "./wildlife.mjs";
import * as workRoles from "./work-roles.mjs";
import * as weather from "./weather.mjs";

const all = { ...access, ...assignment, ...attention, ...changes, ...create, ...daylight, ...display, ...editor, ...editorFind, ...editorLanguages, ...forestAudio, ...forestNews, ...hidden, ...information, ...keyboard, ...language, ...layout, ...lowered, ...many, ...narrow, ...nudge, ...output, ...projects, ...quit, ...remove, ...residentColors, ...restore, ...resume, ...search, ...season, ...sessions, ...setup, ...stroll, ...terminal, ...walking, ...wildlife, ...workRoles, ...weather };
const names = process.argv.slice(2);
for (const name of names) if (!Object.hasOwn(all, name)) throw new Error(`Unknown scenario: ${name}`);
let failed = 0;
const left = [...(names.length ? names : Object.keys(all))];
// A few at a time: each holds a 3D view, and some scenarios measure what happens within a second.
await Promise.all(Array.from({ length: Number(process.env.MOSSBAND_E2E_JOBS ?? 3) }, async () => {
  for (let name; (name = left.shift());) {
    try {
      await alone(all[name]);
      console.log("ok  ", name);
    } catch (error) {
      failed++;
      console.log("FAIL", name, error.stack);
    }
  }
}));
await close();
if (failed) process.exitCode = 1;
