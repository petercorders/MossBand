// Keep the transport separate from the form so a future submission service can
// implement the same contract without changing the fields or their validation.
export function githubHandoff(repository, template, fields) {
  const blank = new URL(repository + "/issues/new");
  blank.searchParams.set("template", template);
  const prefilled = new URL(blank);
  for (const { name, value } of fields) prefilled.searchParams.set(name, value);
  // Measure the encoded URL. Korean and emoji take substantially more bytes
  // than their original text. Leave headroom for login and redirect wrappers.
  return { blank, prefilled: prefilled.href.length <= 6000 ? prefilled : null };
}

const form = typeof document === "undefined" ? null : document.getElementById("feedback-form");
if (form) {
  const fallback = document.getElementById("report-fallback");
  const report = document.getElementById("report-text");
  const blankLink = document.getElementById("report-blank");
  const copy = document.getElementById("report-copy");
  const status = document.getElementById("report-status");

  function active() {
    return form.querySelector('[data-issue-kind="' + form.elements.kind.value + '"]');
  }

  function activate() {
    const selected = active();
    for (const section of form.querySelectorAll("[data-issue-kind]")) {
      const inactive = section !== selected;
      section.hidden = section.inert = inactive;
      for (const field of section.querySelectorAll("input, textarea")) field.disabled = inactive;
    }
    fallback.hidden = true;
  }

  form.addEventListener("change", event => {
    if (event.target.name === "kind") activate();
  });
  form.addEventListener("input", () => { fallback.hidden = true; });
  form.addEventListener("submit", event => {
    event.preventDefault();
    const selected = active();
    const fields = Array.from(selected.querySelectorAll("input, textarea"));
    const { blank, prefilled } = githubHandoff(form.dataset.github, selected.dataset.template, fields);
    if (prefilled) {
      const a = document.createElement("a");
      a.href = prefilled.href;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.click();
      return;
    }
    report.value = fields.map(field => field.labels[0].textContent + "\n" + field.value).join("\n\n");
    blankLink.href = blank.href;
    status.textContent = "";
    fallback.hidden = false;
    document.getElementById("long-issue").focus();
  });
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(report.value);
      status.textContent = copy.dataset.ok;
    } catch {
      report.focus();
      report.select();
      status.textContent = copy.dataset.fail;
    }
  });
  activate();
  form.hidden = false;
  window.addEventListener("pageshow", event => { if (event.persisted) activate(); });
}
