import { cp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { canonical, github, languages, route, routes } from "./config.mjs";
import { escape, pageContext } from "./html.mjs";
import { markdownHTML } from "./markdown.mjs";
import { readGitHub, resolvePlatforms, verifyDownloads } from "./releases.mjs";
import { buildDemo } from "./demo-build.mjs";

export const root = fileURLToPath(new URL("../", import.meta.url));
const out = resolve(root, process.env.MOSSBAND_SITE_OUT ?? "site/dist");
const site = join(root, "site");
const load = file => readFile(join(root, file), "utf8");
const source = file => github + "/blob/main/" + file;
const branchArchive = file => github + "/tree/main/" + file;

async function save(file, body) {
  const target = join(out, file);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, body);
}

function excerpt(contents, heading) {
  const start = contents.indexOf("\n## " + heading + "\n");
  if (start < 0) throw new Error("Missing privacy section " + heading);
  return contents.slice(start).split(/\n## /)[1].slice(heading.length).trim();
}

const metadata = await readGitHub();
const platforms = await verifyDownloads(resolvePlatforms(metadata.releases), metadata.offline);
const packageNotices = JSON.parse(await load("scripts/notices-index.json")).entries;
const licence = await load("LICENSE");
await buildDemo(root, join(out, "demo"), licence);
await mkdir(join(out, "assets"), { recursive: true });
await Promise.all([
  ...["site.css", "boot.js", "report.js"].map(name => cp(join(site, name), join(out, "assets", name))),
  cp(join(site, "media", "icon.webp"), join(out, "assets", "icon.webp")),
]);

for (const lang of languages) {
  const ko = lang === "ko";
  const guideFile = "docs/guide" + (ko ? "" : ".en") + ".md";
  const readmeFile = ko ? "docs/readme/README.ko.md" : "README.md";
  const reviewFile = ko ? "docs/mossband-release-notices.md" : "site/release-review.en.md";
  const [guide, privacy, review] = await Promise.all([load(guideFile), load(readmeFile), load(reviewFile)]);
  const target = join(out, "assets", lang);
  const existing = join(root, "docs/assets/readme", ko ? "" : "en");
  await mkdir(target, { recursive: true });
  const photos = (await readdir(existing)).filter(name => name.endsWith(".webp") && name !== "raise-hand.webp");
  await Promise.all(photos.map(name => cp(join(existing, name), join(target, name))));
  await cp(join(site, "media", lang), target, { recursive: true });

  for (const page of routes) {
    const ctx = pageContext(lang, page, metadata);
    const { t, text, link, external, layout, intro } = ctx;
    const prose = body => '<article class="reading prose">' + body + '</article>';
    const paragraph = body => '<p>' + body + '</p>';
    const heading = title => '<h2>' + title + '</h2>';
    let html;
    switch (page) {
      case "home": html = ctx.home(platforms); break;
      case "download": html = ctx.download(platforms); break;
      case "report": html = ctx.report(); break;
      case "docs":
        html = layout(t("guideTitle"), t("guideLead"), intro("guideTitle", "guideLead") +
          prose(markdownHTML(guide, ctx, guideFile) + heading(t("report")) + paragraph(
            text(["Use the feedback page for issues or suggestions.", "버그를 알리거나 개선을 제안하려면 의견 양식을 사용하세요."]) + " " + link("report"))));
        break;
      case "changelog": {
        const releases = metadata.releases.map(item => {
          const title = escape(item.name || item.tag_name);
          const date = new Date(item.published_at);
          const releaseLink = github + "/releases/tag/" + encodeURIComponent(item.tag_name);
          return '<section><h2>' + external(releaseLink, title) + '</h2>' + paragraph(
            Number.isNaN(date.valueOf()) ? "" : '<time datetime="' + date.toISOString().slice(0, 10) + '">' +
            escape(new Intl.DateTimeFormat(lang, { dateStyle: "long", timeZone: "UTC" }).format(date)) + '</time>') +
            markdownHTML(item.body ?? "", ctx, null, { skipTitle: false, remoteLinks: true }) + '</section>';
        }).join("");
        html = layout(t("changelog"), t("changesLead"), intro("changelog", "changesLead") + prose(
          (releases || paragraph(t(metadata.offline ? "releaseUnknown" : "noReleases"))) +
          paragraph(external(github + "/releases", t("allReleases"))) + heading(t("releaseReview")) + paragraph(t("reviewLead")) +
          markdownHTML(review, ctx, reviewFile) +
          paragraph(external(source("docs/mossband-release-notices.md"), text(["Read the review in Korean on GitHub", "GitHub에서 검토 원문 보기"]))) +
          paragraph(link("notices"))));
        break;
      }
      case "privacy":
        html = layout(t("privacy"), t("webPrivacyText"), '<div class="reading page-intro"><h1>' + t("privacy") + '</h1></div>' +
          prose(heading(t("webPrivacy")) + paragraph(t("webPrivacyText")) + heading(t("appPrivacy")) +
            markdownHTML(excerpt(privacy, ko ? "개인정보" : "Privacy"), ctx, readmeFile)));
        break;
      case "license":
        html = layout(t("license"), t("licenseText"), intro("license", "licenseText") +
          prose('<pre>' + escape(licence) + '</pre>' + paragraph(link("notices"))));
        break;
      case "notices": {
        const labels = {
          app: ["Mossband app and icon", "Mossband 앱과 아이콘"],
          npm: ["JavaScript packages", "JavaScript 패키지"],
          cargo: ["Rust packages", "Rust 패키지"],
        };
        const table = Object.entries(labels).map(([kind, label]) => {
          const entries = packageNotices.filter(item => item.kind === kind ||
            kind === "app" && item.kind !== "cargo" && item.kind !== "npm");
          const heading = text(label) + " (" + entries.length + ")";
          const rows = entries.map(item => {
            const url = kind === "cargo" ? "https://crates.io/crates/" + encodeURIComponent(item.name) + "/" + item.version :
              kind === "npm" ? "https://www.npmjs.com/package/" + item.name + "/v/" + item.version : github;
            return '<tr><th scope="row">' + external(url, escape(item.name)) + '</th><td>' + escape(item.version ?? "") +
              '</td><td>' + escape(item.selectedLicense ?? item.license ?? "") + '</td></tr>';
          }).join("");
          return '<details' + (kind === "npm" ? ' open' : '') + '><summary>' + heading + '</summary>' +
            '<div class="table-scroll" tabindex="0" role="region" aria-label="' + heading + '"><table><thead><tr>' +
            ["package", "version", "license"].map(key => '<th scope="col">' + t(key) + '</th>').join("") +
            '</tr></thead><tbody>' + rows + '</tbody></table></div></details>';
        }).join("");
        html = layout(t("notices"), t("noticesText"), intro("notices", "noticesText") + prose(
          paragraph(external(source("scripts/notice-sources/index.json"), t("noticeSources")) + " · " +
            external(branchArchive("scripts/notice-sources"), t("noticeFiles")) + " · " + link("changelog", t("releaseReview"))) + table));
        break;
      }
      case "404":
        html = layout(t("error"), t("errorText"), intro("error", "errorText") + '<div class="reading section">' +
          ctx.button("home") + '</div>');
        break;
    }
    await save(route(lang, page) + (page === "404" ? "" : "index.html"), html);
  }
}

const pages = routes.filter(page => page !== "404");
await save("sitemap.xml", '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n' +
  languages.flatMap(lang => pages.map(page => '<url><loc>' + canonical + route(lang, page) + '</loc>' +
    languages.map(locale => '<xhtml:link rel="alternate" hreflang="' + locale + '" href="' + canonical + route(locale, page) + '"/>').join("") +
    '</url>')).join("\n") + '\n</urlset>\n');
await save("robots.txt", "User-agent: *\nAllow: /\nSitemap: " + canonical + "sitemap.xml\n");
await save(".nojekyll", "");
await save("assets/release-links.json", JSON.stringify(platforms.filter(item => item.url).map(item => item.url)));
console.log("Built " + routes.length * languages.length + " website pages");
if (!metadata.offline) console.log("GitHub metadata: " + metadata.releases.length + " published releases, " +
  (metadata.stars === null ? "star count unavailable" : metadata.stars + " stars"));
