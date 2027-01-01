import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { canonical, languages, route, routes } from "./config.mjs";
import { cards, comparison, copy, demoViews, faq, features, issueForms, residentStates, tour } from "./content.mjs";
import { resolvePlatforms, verifyDownloads } from "./releases.mjs";
import { github } from "./config.mjs";
import { pageContext } from "./html.mjs";
import { markdownHTML } from "./markdown.mjs";
import { githubHandoff } from "./report.js";

function pair(location, value, universal = false) {
  if (!Array.isArray(value) || value.length !== 2 || value.some(text => typeof text !== "string" || !text.trim()) ||
      !universal && !/[가-힣]/u.test(value[1])) {
    throw new Error("Missing translation for " + location);
  }
}

for (const [name, value] of Object.entries(copy)) pair(name, value);
for (const [name, [, title, desc]] of Object.entries(features)) {
  pair(name + " title", title);
  pair(name + " description", desc);
}
for (const name of [...cards, ...demoViews, ...tour]) {
  if (!Object.hasOwn(features, name)) throw new Error("Missing feature " + name);
}
for (const [i, [, title, desc]] of residentStates.entries()) {
  pair("resident title " + i, title);
  pair("resident description " + i, desc);
}
for (const [i, row] of comparison.entries()) row.forEach((value, j) => pair("comparison " + i + "." + j, value));
for (const [i, [q, a]] of faq.entries()) { pair("question " + i, q); pair("answer " + i, a); }
for (const platform of resolvePlatforms([])) {
  pair(platform.id, platform.detail, true);
  if (platform.state !== "preparing") throw new Error("Unverified platform state: " + platform.id);
}

for (const [kind, { template, fields }] of Object.entries(issueForms)) {
  const source = await readFile(new URL("../.github/ISSUE_TEMPLATE/" + template, import.meta.url), "utf8");
  const expected = Array.from(source.matchAll(/^\s*-\s+type: (input|textarea)\s*\n\s+id: ([\w-]+)/gm), match => match[2] + ":" + match[1]);
  const actual = fields.map(([id, type]) => id + ":" + type);
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error("Feedback fields differ from " + template);
  for (const [id, , name, help] of fields) {
    pair(kind + "." + id, name);
    if (help) pair(kind + "." + id + " help", help);
  }
}
const values = [{ name: "title", value: "숲 & trees?" }, { name: "versions", value: "Example\n0.1.0" }];
const ok = githubHandoff(github, "bug_report.yml", values);
if (ok.prefilled?.searchParams.get("title") !== values[0].value || ok.prefilled.searchParams.get("versions") !== values[1].value ||
    ok.blank.searchParams.has("title") || githubHandoff(github, "bug_report.yml", [{ name: "result", value: "숲".repeat(2000) }]).prefilled) {
  throw new Error("GitHub feedback query round trip or long-text fallback failed");
}

const zipReleaseBase = github + "/releases/download/v0.1.0/";
const releaseAsset = (name, size = 1234567) => ({
  name, size, state: "uploaded", digest: "sha256:" + "a".repeat(64), browser_download_url: zipReleaseBase + name,
});
const zip = releaseAsset("Mossband-0.1.0-macos-arm64.zip");
const zipRelease = { tag_name: "v0.1.0", assets: [zip, releaseAsset(zip.name + ".sha256", 96)] };
const zipPlatforms = resolvePlatforms([zipRelease]);
assert.deepEqual(zipPlatforms.filter(item => item.state === "available").map(item => [item.id, item.url, item.version]),
  [["mac-arm64", zip.browser_download_url, "v0.1.0"]], "The published Apple Silicon ZIP must be the only available download");
assert(zipPlatforms.filter(item => item.id !== "mac-arm64").every(item => item.state === "preparing" && !item.url));
const intelZip = releaseAsset("Mossband-0.1.0-macos-x86_64.zip");
const armDmg = releaseAsset("Mossband-0.1.0-macos-arm64.dmg");
const prefs = resolvePlatforms([{ ...zipRelease, assets: [zip, intelZip, armDmg] }]);
assert.deepEqual(prefs.filter(item => item.url).map(item => [item.id, item.file]),
  [["mac-arm64", armDmg.name], ["mac-x64", intelZip.name]]);
const appImage = releaseAsset("Mossband-0.1.0-linux-x86_64.AppImage");
const deb = releaseAsset("Mossband-0.1.0-linux-x86_64.deb");
const linux = resolvePlatforms([{ ...zipRelease, assets: [appImage, deb] }]);
assert.deepEqual(linux.filter(item => item.url).map(item => [item.id, item.file]),
  [["linux", appImage.name], ["linux-deb", deb.name]]);
for (const lang of languages) {
  const html = pageContext(lang, "download", { stars: null }).download(linux);
  const section = html.split('id="linux">')[1]?.split("</section>")[0];
  assert(section?.includes(appImage.browser_download_url) && section.includes(deb.browser_download_url));
}
const windows = resolvePlatforms([{ ...zipRelease, assets: ["x64", "arm64"].map(arch =>
  releaseAsset("Mossband-0.4.0-windows-" + arch + "-setup.exe")) }]).filter(item => item.url);
assert.deepEqual(windows.map(item => item.id), ["win-x64", "win-arm64"]);
for (const lang of languages) {
  const page = pageContext(lang, "download", { stars: null });
  assert.equal(page.download(windows).split(page.t("windowsInstall")).length, 3);
}
const unrelatedAssets = [deb.name + ".sha256", "Mossband-0.1.0-macos-arm64.zip.sha256", "Mossband-0.1.0-macos-arm64.app.tar.gz",
  "Mossband-0.1.0-macos-arm64.app.tar.gz.sig", "latest.json", "Mossband-0.1.0-windows-arm64.zip",
  "Mossband-0.1.0-linux-x64.zip", "OtherApp-0.1.0-macos-arm64.zip"].map(name => releaseAsset(name));
assert(resolvePlatforms([{ ...zipRelease, assets: unrelatedAssets }]).every(item => item.state === "preparing" && !item.url));
const releaseNotes = [
  `[Installer](${zip.browser_download_url})`,
  `[Updater archive](${zipReleaseBase}Mossband-0.1.0-macos-arm64.app.tar.gz)`,
  `[Updater signature](${zipReleaseBase}Mossband-0.1.0-macos-arm64.app.tar.gz.sig?download=1)`,
  `[Updater manifest](${zipReleaseBase}latest%2Ejson)`,
].join("\n");
const releaseHtml = markdownHTML(releaseNotes, {}, null, { remoteLinks: true });
assert.deepEqual([...releaseHtml.matchAll(/href="([^"]+)"/g)].map(match => match[1]), [zip.browser_download_url]);

const base = github + "/releases/download/v0.4.0/";
const unsigned = { name: "Mossband_x64-setup.exe", browser_download_url: base + "Mossband_x64-setup.exe", size: 50000, state: "uploaded" };
const asset = { name: "Mossband_aarch64.dmg", browser_download_url: base + "Mossband_aarch64.dmg",
  size: 1234567, state: "uploaded", digest: "sha256:" + "a".repeat(64) };
const release = { tag_name: "v0.4.0", assets: [unsigned, asset] };
const links = resolvePlatforms([release]).filter(platform => platform.url);
if (links.length !== 1 || links[0].id !== "mac-arm64" || links[0].url !== asset.browser_download_url ||
    links[0].sha256 !== "a".repeat(64) || links[0].bytes !== asset.size || links[0].version !== release.tag_name ||
    resolvePlatforms([{ ...release, prerelease: true }]).some(platform => platform.url)) {
  throw new Error("Release assets did not resolve as expected");
}
const brew = (await verifyDownloads(resolvePlatforms([]), false)).find(platform => platform.id === "brew");
const brewCommand = "brew tap petercorders/mossband " + github + " && brew install --cask petercorders/mossband/mossband";
assert.equal(brew.command, brewCommand);
for (const lang of languages) {
  const html = pageContext(lang, "download", { stars: null }).download([brew]);
  assert(html.includes('data-copy="' + brewCommand.replace("&&", "&amp;&amp;") + '"'), "The Homebrew command needs a copy button");
}
const originalFetch = globalThis.fetch;
try {
  globalThis.fetch = async (url, options) => {
    assert.equal(url, asset.browser_download_url);
    assert.equal(options.method, "HEAD");
    return new Response(null, { status: 404 });
  };
  await assert.rejects(verifyDownloads(links, false), /Release download could not be verified/);
} finally {
  globalThis.fetch = originalFetch;
}

const expected = Object.fromEntries(languages.map(lang => [lang, routes.map(page => route(lang, page) + (page === "404" ? "" : "index.html"))]));
const out = process.env.MOSSBAND_SITE_OUT ?? fileURLToPath(new URL("dist/", import.meta.url));
const result = spawnSync("python3", [fileURLToPath(new URL("audit.py", import.meta.url)), out, canonical, JSON.stringify(expected)], { stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
