import { readFile } from "node:fs/promises";
import { github, repository } from "./config.mjs";

const definitions = JSON.parse(await readFile(new URL("./platforms.json", import.meta.url), "utf8"));
const digestPattern = /^sha256:[a-f0-9]{64}$/i;
const safeFile = /^[\w.-]+$/;

export function updaterArtifact(path) {
  return /(?:\.app\.tar\.gz|\.sig|(?:^|\/)latest\.json)$/i.test(path);
}

export async function readGitHub() {
  if (process.argv.includes("--offline")) return { releases: [], stars: null, offline: true };
  async function get(path) {
    const headers = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2026-03-10" };
    if (process.env.GITHUB_ACTIONS === "true" && process.env.GH_TOKEN) headers.Authorization = "Bearer " + process.env.GH_TOKEN;
    const response = await fetch("https://api.github.com/repos/" + repository + path, {
      headers, signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error("GitHub API " + response.status + " at " + path);
    return { value: await response.json(), more: /rel="next"/.test(response.headers.get("link") ?? "") };
  }
  const [repo, releases] = await Promise.allSettled([get(""), (async () => {
    const result = [];
    for (let page = 1; ; page++) {
      const { value, more } = await get("/releases?per_page=100&page=" + page);
      result.push(...value.filter(release => !release.draft));
      if (!more) return result;
    }
  })()]);
  for (const response of [repo, releases]) {
    if (response.status === "rejected") console.warn(response.reason.message);
  }
  if (process.env.GITHUB_ACTIONS && releases.status === "rejected") throw releases.reason;
  const stars = repo.value?.value.stargazers_count;
  return { releases: releases.value ?? [], stars: Number.isInteger(stars) ? stars : null, offline: releases.status === "rejected" };
}

export function resolvePlatforms(releases) {
  const latest = releases.find(release => !release.prerelease);
  if (!latest) return definitions;
  return definitions.map(platform => {
    if (!platform.asset) return platform;
    const findAsset = expression => {
      const pattern = new RegExp(expression, "i");
      return latest.assets.find(item => {
        const expected = github + "/releases/download/" + encodeURIComponent(latest.tag_name) + "/" + item.name;
        return item.state === "uploaded" && !updaterArtifact(item.name) && pattern.test(item.name) && safeFile.test(item.name) &&
          item.browser_download_url === expected && Number.isSafeInteger(item.size) && item.size > 0 && digestPattern.test(item.digest);
      });
    };
    const asset = findAsset(platform.asset) ?? (platform.zipAsset && findAsset(platform.zipAsset));
    if (!asset) return platform;
    return {
      ...platform, state: "available", url: asset.browser_download_url, version: latest.tag_name,
      file: asset.name, bytes: asset.size, sha256: asset.digest.slice(7),
    };
  });
}

export async function verifyDownloads(platforms, offline) {
  if (offline) return platforms;
  return Promise.all(platforms.map(async platform => {
    if (platform.url) {
      const response = await fetch(platform.url, { method: "HEAD", signal: AbortSignal.timeout(15_000) });
      if (!response.ok) throw new Error("Release download could not be verified: " + platform.url + " (" + response.status + ")");
    }
    if (!platform.cask) return platform;
    // This repository is its own tap, so the cask is published with the site's source.
    const cask = await readFile(new URL("../Casks/" + platform.cask + ".rb", import.meta.url), "utf8");
    if (!cask.startsWith('cask "' + platform.cask + '" do\n')) throw new Error("Homebrew cask could not be verified: " + platform.cask);
    return { ...platform, state: "available", command: "brew tap petercorders/mossband " + github +
      " && brew install --cask petercorders/mossband/" + platform.cask };
  }));
}
