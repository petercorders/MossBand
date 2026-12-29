export const canonical = "https://mossband.petercoders.com/";
export const repository = "petercorders/MossBand";
export const github = "https://github.com/" + repository;
export const privateReport = github + "/security/advisories/new";
export const routes = ["home", "download", "docs", "changelog", "privacy", "license", "notices", "report", "404"];
export const languages = ["en", "ko"];
export const route = (lang, page) => (lang === "ko" ? "ko/" : "") +
  (page === "home" ? "" : page === "404" ? "404.html" : page + "/");
