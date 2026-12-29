// Every sentence of the window is in src/text.ts, in both languages, and nowhere else.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { resolve, sentences } from "../src/text.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
const files = (folder, end) => fs.readdirSync(path.join(root, folder), { recursive: true }).filter((name) => name.endsWith(end)).map((name) => `${folder}/${name}`);
// Also written as an escape.
const hangul = /[\u1100-\u11ff\u3130-\u318f\uac00-\ud7a3]|\\u\{?(?:11[0-9a-f]{2}|31[3-8][0-9a-f]|a[c-f][0-9a-f]{2}|[bc][0-9a-f]{3}|d[0-7][0-9a-f]{2})/i;
const camel = (name) => name.replace(/_(.)/g, (_, letter) => letter.toUpperCase());

// [["states.idle", "Not started"], …]
const flat = (table, before = "") => Object.entries(table).flatMap(([name, value]) =>
  typeof value === "object" ? flat(value, `${before}${name}.`) : [[before + name, value]]);
const ko = new Map(flat(sentences.ko));
const en = new Map(flat(sentences.en));

// Comments may be in any language. Strings that look like one, such as an address, are kept.
const code = (source) => source.replace(/("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_, string) => string ?? "");
const pages = files("src", ".ts").filter((file) => file !== "src/text.ts");
const markup = [read("index.html"), ...pages.map((file) => code(read(file)))].join("\n");

test("both languages have the same sentences, with the same values in them", () => {
  assert.deepEqual([...en.keys()].filter((name) => !ko.has(name)), [], "missing in Korean");
  assert.deepEqual([...ko.keys()].filter((name) => !en.has(name)), [], "missing in English");
  for (const [name, sentence] of ko) {
    const other = en.get(name);
    assert.equal(typeof other, typeof sentence, name);
    for (const one of [sentence, other]) {
      if (typeof one === "string") assert(one.trim(), `${name} is empty`);
      else {
        // Every value has to be read again in the sentence. Numbers are chosen so that no part drops out.
        const values = Array.from({ length: one.length }, (_, index) => String(index + 3));
        for (const value of values) assert(one(...values).includes(value), `${name} leaves out a value`);
      }
    }
    if (typeof sentence === "function") assert.equal(other.length, sentence.length, name);
  }
});

test("English holds no Korean but the name of that language", () => {
  const said = (value) => typeof value === "function" ? value("1", "2", "3") : value;
  assert.deepEqual([...en].filter(([name, value]) => name !== "menu.korean" && hangul.test(said(value))).map(([name]) => name), []);
});

test("English counts one thing as one", () => {
  const { en } = sentences;
  assert.equal(en.counts(1, 1, 1), "1 project · 1 worktree · 1 session");
  assert.equal(en.counts(2, 0, 3), "2 projects · 0 worktrees · 3 sessions");
  assert.equal(en.quitRunning(1), "1 resident has a session running.");
  assert.equal(en.quitEnds(1), "Quitting ends this session.");
  assert.equal(en.quitEnds(2), "Quitting ends all 2 sessions.");
  assert.match(en.faults.sessionsRunning("1"), /has 1 running session,/);
  assert.match(en.faults.sessionsRunning("2"), /has 2 running sessions,/);
  assert.deepEqual([[0, 0], [0, 5], [1, 0], [2, 7]].map((time) => en.waited(...time)), ["just now", "5 min", "1 hr", "2 hr 7 min"]);
});

test("no sentence is written outside src/text.ts", () => {
  const found = [];
  const look = (file, source) => source.split("\n").forEach((line) => { if (hangul.test(line)) found.push(`${file}: ${line.trim()}`); });
  for (const file of pages) look(file, code(read(file)));
  look("index.html", read("index.html").replace(/<!--[\s\S]*?-->/g, ""));
  for (const file of files("src", ".css")) look(file, read(file).replace(/\/\*[\s\S]*?\*\//g, ""));
  for (const file of files("src-tauri/src", ".rs")) look(file, code(read(file).split("#[cfg(test)]\nmod tests")[0].split("#[cfg(test)]\npub mod tests")[0]));
  look("tauri.conf.json", read("src-tauri/tauri.conf.json"));
  assert.deepEqual(found, []);
  // Neither is an English one: text in the markup is a name, a key or a sign.
  const words = [read("index.html").match(/<body>[\s\S]*<\/body>/)[0], read("src/editor.ts").match(/const editorMarkup = `[\s\S]*?`/)[0]].join("\n")
    .replace(/<!--[\s\S]*?-->/g, "").replace(/<kbd>.*?<\/kbd>/g, "").match(/>[^<>`]*[A-Za-z][^<>`]*</g) ?? [];
  assert.deepEqual(words.map((word) => word.slice(1, -1).trim()).sort(), ["Codex", "Git", "Mossband"]);
  assert.deepEqual(markup.match(/[^-](aria-label|aria-description|title|placeholder|alt)=["'][^"'$]*["']/g) ?? [], []);
  assert.match(read("index.html"), /<title>Mossband<\/title>/);
  // Nor one that the code puts there itself: letters in a string that goes to the page or into a name.
  const direct = /(?:\.(?:textContent|innerText|title|placeholder|ariaLabel|ariaDescription)\s*=|setText\([^,]+,|setAttribute\("(?:aria-label|aria-description|title|placeholder)",)([^;\n]*)/g;
  const written = [...pages.map((file) => code(read(file))).join("\n").matchAll(direct)]
    .flatMap(([, value]) => value.replace(/\$\{[^}]*\}/g, "").match(/"[^"]*"|'[^']*'|`[^`]*`/g) ?? []).filter((string) => /[A-Za-z]{2}/.test(string));
  assert.deepEqual(written, []);
  // Wherever it goes: two words or more that begin like a sentence. These two are names of CodeMirror's own.
  const strings = pages.flatMap((file) => code(read(file)).match(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/g) ?? []);
  assert.deepEqual(strings.filter((string) => /^.[A-Z][a-z]* [a-z]/.test(string)), ['"Control character"', '"Selection deleted"']);
  // Rust hands on what Git or the system said, and never words of its own.
  for (const file of files("src-tauri/src", ".rs")) {
    const own = code(read(file).split(/#\[cfg\(test\)\]\n(?:pub )?mod tests/)[0]).matchAll(/(?:Fault::(?:said|with)\(\s*[\w:]+,|_error\()\s*(?:format!\(\s*)?("[^"]*")/g);
    assert.deepEqual([...own].map(([, string]) => string.replace(/\{[^}]*\}/g, "")).filter((string) => /[A-Za-z]{2}/.test(string)), [], file);
  }
});

test("every sentence the markup and the code name is there, and none is left over", () => {
  const named = [...markup.matchAll(/data-t(?:-label|-title|-placeholder)?="([^"]*)"/g)].map(([, name]) => name);
  assert(named.length > 60);
  assert.deepEqual(named.filter((name) => typeof ko.get(name) !== "string"), []);
  const used = new Set([...named, ...[...markup.matchAll(/\bt\.(\w+)/g)].map(([, name]) => name)]);
  assert.deepEqual(Object.keys(sentences.ko).filter((name) => !used.has(name)), []);
  assert.deepEqual([...used].filter((name) => !Object.hasOwn(sentences.ko, name)), []);
});

test("Rust and the window have the same names for faults, activities, states and the menu", () => {
  const variants = read("src-tauri/src/fault.rs").match(/pub enum Code \{([\s\S]*?)\n\}/)[1].match(/^ {4}[A-Z]\w*/gm)
    .map((name) => name.trim()).map((name) => name[0].toLowerCase() + name.slice(1));
  assert(variants.length > 40);
  assert.deepEqual(variants.toSorted(), Object.keys(sentences.ko.faults).toSorted());
  const words = read("src-tauri/src/menu.rs").match(/pub struct Words \{([\s\S]*?)\n\}/)[1].match(/\w+(?=: (?:String|Notice))/g).map(camel);
  assert.deepEqual(words.toSorted(), Object.keys(sentences.ko.menu).toSorted());
  // The one sentence Rust has itself, for an app that stopped before the page could send any.
  const own = read("src-tauri/src/stuck.rs").match(/fn default\(\) -> Self \{([\s\S]*?)\n {4}\}/)[1];
  assert.deepEqual([...own.matchAll(/(\w+): "([^"]*)"\.into/g)].map(([, name, text]) => [name, text]), Object.entries(sentences.en.menu.stuck));
  const names = (file, type) => read(`src-tauri/src/${file}.rs`).match(new RegExp(`pub enum ${type} \\{([\\s\\S]*?)\\n\\}`))[1].match(/^ {4}[A-Z]\w*/gm).map((name) => name.trim().toLowerCase());
  // "none" and "using" are no sentences of their own, and the page alone knows "checking" and "failed".
  assert.deepEqual([...names("activity", "Report"), ...names("activity", "Step")].filter((name) => !["none", "using"].includes(name)).toSorted(),
    Object.keys(sentences.ko.activity).filter((name) => !["checking", "failed"].includes(name)).toSorted());
  assert.deepEqual(names("terminal", "Status").toSorted(), Object.keys(sentences.ko.states).toSorted());
  assert.deepEqual(names("attention", "Kind").toSorted(), Object.keys(sentences.ko.waits).toSorted());
  // Every fault is one that something in the app can say.
  const rust = files("src-tauri/src", ".rs").filter((file) => !file.endsWith("/fault.rs")).map((file) => code(read(file))).join("\n");
  assert.deepEqual(variants.filter((name) => !new RegExp(`\\bCode::${name[0].toUpperCase()}${name.slice(1)}\\b`).test(rust)), []);
});

test("only Korean gets Korean, and a choice comes before macOS", () => {
  const cases = { "ko": "ko", "ko-KR": "ko", "ko-Kore-KR": "ko", "en-US": "en", "ja-JP": "en", "kok-IN": "en", "": "en" };
  for (const [system, language] of Object.entries(cases)) assert.equal(resolve("system", system), language, system);
  assert.equal(resolve("en", "ko-KR"), "en");
  assert.equal(resolve("ko", "fr-FR"), "ko");
});

test("the shared first-task warning applies to both tools", () => {
  assert.match(read("index.html"), /id="terminal-task-help"[^>]*data-t="taskPrivacy"/);
  for (const { taskPrivacy } of Object.values(sentences)) {
    assert.doesNotMatch(taskPrivacy, /Codex|Claude/i);
    assert.match(taskPrivacy, /process list|프로세스 목록/);
  }
});

test("an uncertain Claude spot launch never tells the user to check Codex", () => {
  for (const table of Object.values(sentences)) {
    const result = table.taskStartFailed("fern", table.claudeName, table.faults.taskUncertain);
    assert.doesNotMatch(result, /Codex/i);
  }
});
