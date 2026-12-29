for (const group of document.querySelectorAll("[data-tabs]")) {
  const tabs = Array.from(group.querySelectorAll('[role="tab"]'));
  function select(tab, focus) {
    for (const option of tabs) {
      const active = option === tab;
      option.setAttribute("aria-selected", String(active));
      option.tabIndex = active ? 0 : -1;
      document.getElementById(option.getAttribute("aria-controls")).hidden = !active;
    }
    if (focus) tab.focus();
    group.dispatchEvent(new CustomEvent("viewchange", { detail: tab.getAttribute("aria-controls"), bubbles: true }));
  }
  for (const [index, tab] of tabs.entries()) {
    tab.addEventListener("click", () => select(tab, false));
    tab.addEventListener("keydown", event => {
      const focus = {
        ArrowLeft: (index + tabs.length - 1) % tabs.length,
        ArrowRight: (index + 1) % tabs.length,
        Home: 0,
        End: tabs.length - 1,
      }[event.key];
      if (focus === undefined) return;
      event.preventDefault();
      select(tabs[focus], true);
    });
  }
}

const download = document.querySelector("[data-download]");
if (download) {
  const available = new Set((download.dataset.available ?? "").split(" "));
  const os = navigator.userAgentData?.platform ?? navigator.platform;
  const agent = navigator.userAgent;
  const ios = /iPhone|iPad|iPod/i.test(agent + " " + os) || /Mac/i.test(os) && navigator.maxTouchPoints > 1;
  const platform = ios ? ["iOS", "ios"] :
    /Android/i.test(agent) ? ["Android", "android"] :
    /Mac/i.test(os) ? ["macOS", "macos"] :
    /Win/i.test(os) ? ["Windows", "windows"] :
    /Linux/i.test(os) ? ["Linux", "linux"] : null;
  if (platform) {
    const [name, section] = platform;
    function recommend(label, destination, hide = destination) {
      if (available.has(destination)) {
        download.hash = destination;
        download.textContent = document.documentElement.lang === "ko"
          ? label + "용 " + download.dataset.prefix : download.dataset.prefix + " for " + label;
      }
      const other = document.querySelector('[data-platform="' + hide + '"]');
      if (other) other.hidden = true;
    }
    recommend(name, section, ios || section === "android" ? "mobile" : section);
    if (section === "macos" || section === "windows") {
      navigator.userAgentData?.getHighEntropyValues(["architecture", "bitness"]).then(({ architecture, bitness }) => {
        if (section === "macos" && architecture === "arm") recommend("macOS Apple Silicon", "mac-arm64");
        if (section === "macos" && architecture === "x86") recommend("macOS Intel", "mac-x64");
        if (section === "windows" && architecture === "arm") recommend("Windows ARM64", "win-arm64", "windows");
        if (section === "windows" && architecture === "x86" && bitness === "64") recommend("Windows x64", "win-x64", "windows");
      }).catch(() => {});
    }
  }
}

for (const control of document.querySelectorAll("[data-copy]")) {
  control.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(control.dataset.copy);
      control.nextElementSibling.textContent = control.dataset.ok;
    } catch {
      control.nextElementSibling.textContent = control.dataset.fail;
    }
  });
}

document.querySelector(".skip").addEventListener("click", event => {
  event.preventDefault();
  const main = document.getElementById("main");
  main.focus();
  main.scrollIntoView();
});

const photo = document.getElementById("photo-view");
if (photo?.showModal) {
  let previous;
  for (const link of document.querySelectorAll("[data-photo-title]")) {
    link.addEventListener("click", event => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      previous = link;
      photo.querySelector("h2").textContent = link.dataset.photoTitle;
      const image = photo.querySelector("img");
      image.src = link.href;
      image.alt = link.dataset.photoTitle;
      photo.showModal();
    });
  }
  photo.addEventListener("close", () => previous?.focus({ preventScroll: true }));
}

const demo = document.querySelector("[data-demo-src]");
if (demo) {
  const button = document.getElementById("demo-live");
  const note = document.getElementById("demo-note");
  const tabs = demo.querySelector('[data-tabs="demo"]');
  const width = matchMedia("(min-width: 48.01rem)");
  const stage = document.createElement("div");
  stage.className = "demo-stage demo-live-stage";
  stage.hidden = true;
  const loading = document.createElement("p");
  loading.className = "demo-loading";
  loading.setAttribute("role", "status");
  loading.textContent = button.dataset.loading;
  stage.append(loading);
  tabs.querySelector(".viewbar").after(stage);
  let frame;
  let seen = false;
  let view = "forest";
  let ready = false;
  let unavailable = false;
  let timeout;

  function post(message) {
    frame?.contentWindow?.postMessage(message, location.origin);
  }

  function stop(failed = false) {
    clearTimeout(timeout);
    frame?.remove();
    frame = undefined;
    ready = false;
    stage.hidden = true;
    demo.dataset.live = "";
    button.textContent = button.dataset.live;
    if (failed) {
      unavailable = true;
      note.textContent = button.dataset.unavailable;
    }
    button.hidden = unavailable || !width.matches;
  }

  function sync() {
    if (!width.matches) stop();
    button.hidden = unavailable || !width.matches;
    post({ mossband: "visible", visible: seen && !document.hidden });
  }

  button.addEventListener("click", () => {
    if (frame) {
      stop();
      return;
    }
    frame = document.createElement("iframe");
    frame.title = demo.querySelector("h2").textContent;
    frame.tabIndex = -1;
    frame.referrerPolicy = "no-referrer";
    frame.setAttribute("sandbox", "allow-scripts allow-same-origin");
    frame.src = demo.dataset.demoSrc;
    stage.hidden = false;
    loading.hidden = false;
    demo.dataset.live = "loading";
    button.textContent = button.dataset.still;
    stage.append(frame);
    timeout = setTimeout(() => stop(true), 12000);
  });
  window.addEventListener("message", event => {
    if (!frame || event.origin !== location.origin || event.source !== frame.contentWindow) return;
    if (event.data?.mossband === "unavailable") stop(true);
    if (event.data?.mossband === "ready") {
      clearTimeout(timeout);
      ready = true;
      frame.removeAttribute("tabindex");
      loading.hidden = true;
      demo.dataset.live = "ready";
      post({ mossband: "show", view });
      sync();
    }
  });
  tabs.addEventListener("viewchange", event => {
    view = event.detail.replace("demo-", "");
    if (ready) post({ mossband: "show", view });
  });
  new IntersectionObserver(([entry]) => {
    seen = entry.isIntersecting;
    sync();
  }).observe(stage);
  width.addEventListener("change", sync);
  document.addEventListener("visibilitychange", sync);
  // Register the interactive entry point only after the static page can paint.
  requestAnimationFrame(() => requestAnimationFrame(sync));
}
