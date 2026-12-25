// Runs every scenario, or the ones named as arguments.
import * as attention from "./attention.mjs";
import * as editor from "./editor.mjs";
import { close } from "./harness.mjs";
import * as quit from "./quit.mjs";
import * as sessions from "./sessions.mjs";
import * as terminal from "./terminal.mjs";

const all = { ...attention, ...editor, ...quit, ...sessions, ...terminal };
const names = process.argv.slice(2);
for (const name of names) if (!Object.hasOwn(all, name)) throw new Error(`Unknown scenario: ${name}`);
let failed = 0;
await Promise.all((names.length ? names : Object.keys(all)).map(async (name) => {
  try {
    await all[name]();
    console.log("ok  ", name);
  } catch (error) {
    failed++;
    console.log("FAIL", name, error.stack);
  }
}));
await close();
if (failed) process.exitCode = 1;
