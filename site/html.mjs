import { createHash } from "node:crypto";
import { canonical, github, privateReport, repository, route } from "./config.mjs";
import { cards, comparison, copy, demoViews, faq, features, issueForms, residentStates, tour } from "./content.mjs";

export function escape(value) {
  return String(value).replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
}

function json(value) { return JSON.stringify(value).replaceAll("<", "\\u003c"); }

export function pageContext(lang, page, metadata) {
  const index = lang === "en" ? 0 : 1;
  const text = pair => escape(pair[index]);
  const t = key => text(copy[key]);
  const alt = lang === "en" ? "ko" : "en";
  const current = route(lang, page);
  const base = "../".repeat(current.split("/").length - 1);
  const href = (dest, to = lang) => base + (route(to, dest) || "./");
  const asset = file => base + "assets/" + file;
  const img = (name, description, eager = false) =>
    '<img src="' + asset(lang + "/" + name + ".webp") + '" alt="' + description + '"' +
    (eager ? ' srcset="' + asset(lang + '/hero-mobile.webp') + ' 680w, ' + asset(lang + '/hero-wide.webp') +
      ' 1280w" sizes="(max-width: 48rem) calc(100vw - 2rem), 74rem" fetchpriority="high"' : ' loading="lazy"') + ' decoding="async">';
  const link = (dest, label = t(dest), attrs = "") => '<a ' + attrs + ' href="' + href(dest) + '">' + label + '</a>';
  const external = (url, label, attrs = "") => '<a ' + attrs + ' href="' + escape(url) + '">' + label + '</a>';
  const button = (dest, label = t(dest), style = "") => link(dest, label, 'class="button ' + style + '"');
  const brand = () => link("home", '<img width="36" height="36" src="' + asset("icon.webp") + '" alt="">Mossband', 'class="brand"');
  const intro = (title, desc, wide = false) =>
    '<div class="page-intro ' + (wide ? 'wrap' : 'reading') + '"><h1>' + t(title) + '</h1><p class="lead">' + t(desc) + '</p></div>';
  const head = (title, description = "") => '<div class="section-head"><h2>' + t(title) + '</h2>' +
    (description ? '<p>' + t(description) + '</p>' : '') + '</div>';

  function layout(title, description, main, options = {}) {
    const location = canonical + current;
    const social = canonical + "assets/" + lang + "/social.jpg";
    const error = page === "404";
    const stars = metadata.stars === null ? "" : ' <span class="star" aria-label="' + t("stars") + ' ' + metadata.stars +
      '">★ ' + metadata.stars + '</span>';
    const fallback = "if(!location.pathname.endsWith('/404.html')){const base=document.createElement('base');" +
      "const project='/" + repository.split("/")[1] + "/';base.href=location.pathname.startsWith(project)?project:'/';" +
      "if(document.documentElement.lang==='ko')base.href+='ko/';document.head.prepend(base)}";
    const hash = createHash("sha256").update(fallback).digest("base64");
    const structured = {
      "@context": "https://schema.org",
      "@type": page === "home" ? "SoftwareApplication" : "WebPage",
      name: page === "home" ? "Mossband" : title,
      description, url: location, inLanguage: lang,
      ...(page === "home" ? { operatingSystem: "macOS 14 or later, Windows 10 or later, Ubuntu 24.04", applicationCategory: "DeveloperApplication", image: social } : {}),
    };
    const policy = "default-src 'self'; script-src 'self'" + (error ? " 'sha256-" + hash + "'" : "") +
      "; style-src 'self'; img-src 'self' data:; connect-src 'none'; font-src 'none'; object-src 'none'; form-action 'none'; base-uri 'self'";
    const alternate = (language, url) => '<link rel="alternate" hreflang="' + language + '" href="' + url + '">';
    return '<!doctype html>\n<html lang="' + lang + '"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<meta http-equiv="Content-Security-Policy" content="' + policy + '">' +
      (error ? '<script>' + fallback + '</script><meta name="robots" content="noindex">' : '') +
      '<title>' + title + ' · Mossband</title><meta name="description" content="' + description + '">' +
      '<meta name="referrer" content="no-referrer"><meta name="theme-color" content="#f6efdf" media="(prefers-color-scheme:light)">' +
      '<meta name="theme-color" content="#171f19" media="(prefers-color-scheme:dark)">' +
      (error ? "" : '<link rel="canonical" href="' + location + '">' + alternate(lang, location) +
        alternate(alt, canonical + route(alt, page)) + alternate("x-default", canonical + route("en", page))) +
      '<meta property="og:type" content="website"><meta property="og:title" content="' + title + ' · Mossband">' +
      '<meta property="og:description" content="' + description + '"><meta property="og:url" content="' + location + '">' +
      '<meta property="og:image" content="' + social + '"><meta property="og:image:width" content="1200">' +
      '<meta property="og:image:height" content="630"><meta property="og:image:alt" content="' + t("demoFallback") + '">' +
      '<meta name="twitter:card" content="summary_large_image"><link rel="icon" href="' + asset("icon.webp") + '">' +
      '<link rel="stylesheet" href="' + asset("site.css") + '"><script type="application/ld+json">' + json(structured) + '</script>' +
      '<script type="module" src="' + asset("boot.js") + '"></script>' +
      (options.report ? '<script type="module" src="' + asset("report.js") + '"></script>' : '') + '</head><body>' +
      '<a class="skip" href="#main">' + t("skip") + '</a><header class="site-header"><div class="wrap bar">' + brand() +
      '<nav aria-label="' + t("nav") + '"><a href="' + href("home") + '#residents">' + t("residents") + '</a>' +
      ["docs", "changelog", "download"].map(dest => link(dest, t(dest), page === dest ? 'aria-current="page"' : "")).join("") +
      '</nav><div class="bar-actions">' + external(github, "GitHub" + stars) +
      external(href(page, alt), alt === "ko" ? "한국어" : "English", 'class="lang" lang="' + alt + '" hreflang="' + alt + '"') +
      '</div></div></header><main id="main" tabindex="-1">' + main + '</main>' +
      '<footer><div class="wrap footer-grid"><div>' + brand() + '</div><div><h2>' + t("product") + '</h2><ul>' +
      ["download", "docs", "changelog"].map(dest => '<li>' + link(dest) + '</li>').join("") +
      '</ul></div><div><h2>' + t("community") + '</h2><ul><li>' + external(github, "GitHub") + '</li><li>' + link("report") +
      '</li><li>' + external(github + "/issues", t("issues")) + '</li></ul></div><div><h2>' + t("legal") + '</h2><ul>' +
      ["privacy", "license", "notices"].map(dest => '<li>' + link(dest) + '</li>').join("") + '</ul></div></div></footer></body></html>\n';
  }

  function views(id, label, entries, render, beforePanels = "") {
    const tabs = '<div class="viewbar" role="tablist" aria-label="' + label + '">' +
      entries.map(([key, name], i) => '<button class="switch" id="' + id + '-tab-' + key + '" role="tab" aria-selected="' +
        (i === 0) + '" tabindex="' + (i === 0 ? '0' : '-1') + '" aria-controls="' + id + '-' + key + '">' + text(name) + '</button>').join("") + '</div>';
    const panels = entries.map(([key, name, desc, photo], i) =>
      '<div id="' + id + '-' + key + '" role="tabpanel" tabindex="0" aria-labelledby="' + id + '-tab-' + key + '"' +
      (i === 0 ? "" : " hidden") + '>' + render(key, text(name), text(desc), photo, i) + '</div>').join("");
    return '<div data-tabs="' + id + '">' + beforePanels + tabs + panels + '</div>';
  }

  const featureEntries = ids => ids.map(key => {
    const [photo, name, desc] = features[key];
    return [key, name, desc, photo];
  });

  function home(platforms) {
    const available = platforms.filter(item => item.state === "available" && item.url)
      .map(item => item.id === "linux-deb" ? "linux" : item.id).join(" ");
    const otherPlatforms = [
      ["mac-arm64", "macOS Apple Silicon"], ["mac-x64", "macOS Intel"], ["windows", "Windows"], ["linux", "Linux"], ["mobile", t("mobilePlatforms")],
    ].map(([key, label]) => '<a data-platform="' + key + '" href="' + href("download") + '#' + key + '">' + label + '</a>').join(" ");
    const demoTools = '<div class="frame-bar"><h2>' + t("demo") + '</h2><p id="demo-note" aria-live="polite">' + t("demoNote") + '</p>' +
      '<button type="button" class="switch" id="demo-live" hidden data-live="' + t("live") + '" data-still="' + t("still") +
      '" data-loading="' + t("loadingDemo") + '" data-unavailable="' + t("liveUnavailable") + '">' + t("live") + '</button></div>';
    const demo = views("demo", t("demoViews"), featureEntries(demoViews), (key, name, desc, photo, i) =>
      '<figure><div class="demo-stage">' + img(i === 0 ? "hero-wide" : photo, i === 0 ? t("demoFallback") : name, i === 0) +
      '</div><figcaption class="tabpanel-copy">' + desc + '</figcaption></figure>', demoTools);
    const residents = views("resident", t("residents"), residentStates.map(([photo, name, desc]) => [photo, name, desc, photo]),
      (key, name, desc, photo) => '<figure>' + img(photo, name) + '<figcaption class="card-copy">' + desc + '</figcaption></figure>');
    const tourBlock = views("tour", t("tourViews"), featureEntries(tour), (key, name, desc, photo) =>
      '<figure class="tour-figure"><figcaption><h3>' + name + '</h3><p>' + desc + '</p></figcaption>' + img(photo, key === "multi-session" ? t("multiSessionAlt") : name) + '</figure>');
    const featureCards = featureEntries(cards).map(([key, name, desc, photo]) =>
      '<article class="card">' + img(photo, "") + '<div class="card-copy"><h3>' + text(name) + '</h3><p>' + text(desc) + '</p>' +
      '<a data-photo-title="' + text(name) + '" aria-label="' + t("viewPhoto") + ' · ' + text(name) + '" href="' +
      asset(lang + "/" + photo + ".webp") + '">' + t("viewPhoto") + '</a></div></article>').join("");
    const factCards = [
      ["source", ["Read the implementation and follow changes in the public repository.", "공개 저장소에서 구현을 읽고 변경 내역을 볼 수 있습니다."], github],
      ["privacy", ["Project records and drafts stay on your Mac. The guide explains what to review before sharing diagnostics.", "프로젝트 기록과 초안은 내 Mac에 남습니다. 진단 파일을 공유하기 전에 확인할 내용은 사용 안내에 있습니다."], href("privacy")],
      ["license", ["Read the MIT licence and the notices for dependencies shipped with the app.", "MIT 라이선스와 앱에 포함된 의존성 고지를 읽어 보세요."], href("license")],
    ].map(([label, description, url]) => '<article class="card card-copy"><h3>' + external(url, t(label)) + '</h3><p>' + text(description) + '</p></article>').join("");
    const compare = comparison.map(([label, mossband, terminal]) => '<tr><th scope="row">' + text(label) +
      '</th><td>' + text(mossband) + '</td><td>' + text(terminal) + '</td></tr>').join("");
    const questions = faq.map(([question, answer, dest]) => '<details><summary>' + text(question) + '</summary><p>' +
      text(answer) + ' ' + link(dest) + '</p></details>').join("");
    return layout(t("hero"), t("intro"),
      '<section class="hero wrap"><h1>' + t("hero") + '</h1><p class="lead">' + t("intro") + '</p>' +
      '<div class="row">' + link("download", t("availableDownloads"), 'class="button" data-download data-prefix="' + t("download") +
        '" data-available="' + escape(available) + '"') +
      external(github, t("github"), 'class="button secondary"') + '</div><div class="platform-links row"><span>' + t("also") +
      '</span>' + otherPlatforms + '</div></section>' +
      '<section class="demo wrap" data-demo-src="' + base + 'demo/?lang=' + lang + '"><div class="frame">' + demo + '</div></section>' +
      '<aside class="factbar"><div class="row wrap"><strong>' + t("facts") + '</strong>' + external(github, t("source")) +
      link("privacy", text(["Local app records", "내 Mac에 저장"])) + link("license", "MIT") + '</div></aside>' +
      '<section id="residents" class="section wrap split"><div>' + head("residentsTitle", "residentsLead") + button("docs", t("docs"), "secondary") +
      '</div><div class="resident">' + residents + '</div></section>' +
      '<section class="section tinted" id="tour"><div class="wrap">' + head("tour") + '<div class="frame tour">' + tourBlock + '</div></div></section>' +
      '<section class="section wrap split" id="agents"><div>' + head("agents", "agentsLead") + '</div><ul class="agent-list"><li>' +
      external("https://developers.openai.com/codex/cli", "Codex CLI") + '</li><li>' +
      external("https://code.claude.com/docs/en/setup", "Claude Code") + '</li></ul></section>' +
      '<section class="section tinted"><div class="wrap">' + head("features") + '<div class="grid">' + featureCards + '</div></div></section>' +
      '<dialog id="photo-view" aria-labelledby="photo-title"><form method="dialog"><div class="row"><h2 id="photo-title"></h2>' +
      '<button class="switch" type="submit" autofocus>' + t("close") + '</button></div></form><img alt=""></dialog>' +
      '<section class="section wrap"><div class="mobile-panel split"><div>' + head("mobile", "mobileText") +
      '<a class="button secondary" href="' + href("download") + '#mobile">' + t("mobilePlatforms") + '</a></div>' + img("night", "") + '</div></section>' +
      '<section class="section wrap">' + head("projectFacts") + '<div class="grid">' + factCards + '</div></section>' +
      '<section class="section tinted"><div class="wrap">' + head("comparison", "comparisonLead") + '<div class="table-scroll"><table class="comparison"><thead><tr><th scope="col">' +
      t("compareTopic") + '</th><th scope="col">Mossband</th><th scope="col">' + t("compareCol") +
      '</th></tr></thead><tbody>' + compare + '</tbody></table></div><p class="table-link">' + link("docs") + '</p></div></section>' +
      '<section class="section reading">' + head("faq") + questions + '</section>' +
      '<section class="section closing"><div class="wrap stack"><h2>' + t("final") + '</h2><p>' + t("finalText") +
      '</p><div class="row">' + button("download", t("download"), "secondary") + link("docs") + '</div></div></section>');
  }

  function download(platforms) {
    const tile = platform => {
      const { id, name, detail, state, file, url, version, bytes, sha256, command } = platform;
      return '<article class="card platform" id="' + (id === "linux" ? "linux-appimage" : id) + '"><h3>' + escape(name) + '</h3><p>' + text(detail) + '</p><p class="status">' +
        t(state === "available" ? "available" : "preparing") + '</p>' +
        (url ? '<dl><dt>' + t("version") + '</dt><dd>' + escape(version) + '</dd><dt>SHA-256</dt><dd><code>' + escape(sha256) +
          '</code></dd></dl><a class="button" data-release-file href="' + escape(url) + '">' + escape(file) + ' · ' +
          new Intl.NumberFormat(lang, { style: "unit", unit: "megabyte", maximumFractionDigits: 1 }).format(bytes / 1e6) +
          ' (' + new Intl.NumberFormat(lang).format(bytes) + ' B)</a>' +
          (id.startsWith("mac-") && /\.zip$/i.test(file) ? '<p>' + t("zipInstall") + '</p>' : '') +
          (id.startsWith("win-") ? '<p>' + t("windowsInstall") + '</p>' : '') +
          (id === "linux" ? '<p>' + t("appImageInstall") + '</p>' : '') +
          (id === "linux-deb" ? '<p>' + t("debInstall") + '</p>' : '') : '') +
        (command ? '<p class="row"><code class="code">' + escape(command) + '</code><button class="switch" type="button" data-copy="' +
          escape(command) + '" data-ok="' + t("copied") + '" data-fail="' + t("copyFailed") + '">' + t("copy") +
          '</button><span role="status"></span></p>' : '') + '</article>';
    };
    const tiles = (...ids) => platforms.filter(platform => ids.includes(platform.id)).map(tile).join("");
    return layout(t("downloadTitle"), t("downloadLead"), intro("downloadTitle", "downloadLead", true) +
      '<section class="wrap download-section" id="macos">' + head("desktop", "desktopLead") +
      '<p>' + t("macRequirements") + ' ' + external(github + (lang === "ko" ?
        "/blob/main/docs/readme/README.ko.md#시작-전-준비" : "/blob/main/README.md#before-you-start"), t("macSetup")) + '</p>' +
      '<p>' + t("firstUpdate") + '</p>' +
      '<div class="row download-nav">' + external(github + "/releases", t("allReleases"), 'class="button secondary"') +
      '<a href="#mobile">' + t("jumpMobile") + '</a></div><div class="grid">' + tiles("mac-arm64", "mac-x64", "brew") +
      '</div><div class="grid download-row" id="windows">' + tiles("win-x64", "win-arm64") +
      '</div><div class="grid download-row" id="linux">' + tiles("linux", "linux-deb") +
      '</div></section>' +
      '<section class="wrap download-section" id="mobile">' + head("mobilePlatforms", "mobileLead") + '<div class="grid">' +
      tiles("ios", "android") + '</div></section>');
  }

  function report() {
    const field = ([name, type, label, help], kind) => {
      const id = kind + "-" + name;
      const hint = help ? ' aria-describedby="' + id + '-help"' : "";
      const attrs = ' id="' + id + '" name="' + name + '" required' + hint;
      return '<div class="field"><label for="' + id + '">' + text(label) + '</label>' +
        (help ? '<small id="' + id + '-help">' + text(help) + '</small>' : '') +
        (type === "textarea" ? '<textarea' + attrs + ' rows="4"></textarea>' : '<input' + attrs + '>') + '</div>';
    };
    const sections = Object.entries(issueForms).map(([kind, form]) => '<section data-issue-kind="' + kind +
      '" data-template="' + form.template + '"' + (kind === "bug" ? "" : " hidden inert") + '>' +
      [["title", "input", copy.issueTitle], ...form.fields].map(entry => field(entry, kind)).join("") + '</section>').join("");
    return layout(t("report"), t("reportLead"), intro("report", "reportLead") +
      '<div class="reading stack"><p>' + t("reportRules") + '</p><p>' + external(privateReport, t("privateReport")) + '</p>' +
      '<form class="stack" id="feedback-form" hidden data-github="' + github + '"><fieldset class="report-switch"><legend>' +
      text(["Type of feedback", "의견 유형"]) + '</legend><div class="row">' + Object.keys(issueForms).map((kind, i) =>
        '<label><input type="radio" name="kind" value="' + kind + '"' + (i === 0 ? " checked" : "") + '> ' + t(kind) + '</label>').join("") +
      '</div></fieldset>' + sections + '<p class="handoff" id="handoff">' + t("handoff") +
      '</p><button type="submit" class="button" aria-describedby="handoff">' + t("openGitHub") + '</button>' +
      '<div id="report-fallback" hidden><p id="long-issue" tabindex="-1">' + t("longIssue") + '</p>' +
      '<textarea id="report-text" class="copy-text" readonly aria-labelledby="long-issue"></textarea><div class="row">' +
      '<button type="button" class="button secondary" id="report-copy" data-ok="' + t("copied") + '" data-fail="' + t("copyFailed") +
      '">' + t("copyReport") + '</button><a id="report-blank" class="button secondary" target="_blank" rel="noopener noreferrer">' + t("openBlank") +
      '</a><span id="report-status" role="status"></span></div></div></form><noscript><p>' + external(github + "/issues/new/choose", t("noscript")) +
      '</p></noscript></div>', { report: true });
  }

  return { lang, text, t, base, href, asset, link, external, button, intro, layout, home, download, report };
}
