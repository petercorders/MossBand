import type { Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { Highlighter } from "@lezer/highlight";
import { invoke } from "@tauri-apps/api/core";
import { localPath, webLink } from "./editor-links";
import { picture, raster, showPicture, vector } from "./editor-picture";
import { isFault } from "./model";
import { t } from "./text";

export const markdown = /\.(?:md|markdown|mdown|mkd)$/i;

function link(raw: string, label: string, path: string, open: (path: string) => void, signal: AbortSignal) {
  const web = webLink(raw);
  const file = web ? undefined : localPath(path, raw);
  if (!web && !file) return null;
  // No href, navigation, prefetch, drag target or browser context-menu action.
  const control = document.createElement("button");
  control.type = "button";
  control.setAttribute("role", "link");
  control.className = "md-link";
  control.textContent = label || raw;
  control.title = web ?? file!;
  control.setAttribute("aria-description", control.title);
  control.addEventListener("click", (event) => {
    if (!event.isTrusted || signal.aborted) return;
    if (file) open(file);
    else void invoke("editor_web_link", { url: web }).catch(() => {
      if (!signal.aborted) control.after(document.createTextNode(" " + t.editorLinkFailed));
    });
  });
  return control;
}

// A tab retains its position and mode, never an inactive DOM or decoded picture.
export class Reading {
  active = false;
  private actual = false;
  private position?: { doc: Text; top: number; source: number };
  private start = 0;
  private controller?: AbortController;
  private element?: HTMLElement;

  focus() {
    this.element?.focus({ preventScroll: true });
  }

  hide(view?: EditorView) {
    const article = this.element;
    this.controller?.abort();
    this.controller = undefined;
    this.element = undefined;
    if (view && article?.classList.contains("editor-reading") && !article.hasAttribute("aria-busy")) {
      const top = article.scrollTop;
      let source = this.position?.source ?? 0;
      if (top !== this.start) {
        const block = this.blockAt(article, top);
        source = top && block ? view.lineBlockAt(Number(block.dataset.from)).top : 0;
      }
      this.position = { doc: view.state.doc, top, source };
    }
    article?.remove();
    if (view) {
      view.dom.hidden = false;
      if (this.position) view.scrollDOM.scrollTop = this.position.source;
      view.requestMeasure();
    }
  }

  private blockAt(article: HTMLElement, top: number) {
    const blocks = article.querySelectorAll<HTMLElement>(":scope > [data-from]");
    let low = 0, high = blocks.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (blocks[mid].offsetTop <= top + 1) low = mid + 1;
      else high = mid;
    }
    return blocks[Math.max(0, low - 1)];
  }

  async show(panel: HTMLElement, view: EditorView | undefined, worktreeId: string, path: string,
    highlight: Highlighter, open: (path: string) => void, resume = false) {
    const controller = this.controller = new AbortController();
    const { signal } = controller;
    const article = this.element = document.createElement("article");
    const text = markdown.test(path);
    article.className = text ? "editor-reading" : "editor-picture";
    article.setAttribute("aria-label", path);
    article.setAttribute("aria-busy", "true");
    article.tabIndex = 0;
    const loading = document.createElement("p");
    loading.textContent = t.editorReading(path);
    article.append(loading);
    let from = 0;
    if (view) {
      const source = view.scrollDOM.scrollTop;
      const doc = view.state.doc;
      if (!resume && (this.position?.doc !== doc || Math.abs(this.position.source - source) > 2)) {
        this.position = { doc, top: -1, source };
      }
      from = view.lineBlockAtHeight(this.position?.source ?? 0).from;
      view.dom.hidden = true;
    }
    panel.append(article);
    try {
      if (!text) {
        const result = await picture(worktreeId, path, signal, undefined, view?.state.sliceDoc());
        if (!signal.aborted) showPicture(article, path, result, this.actual, (full) => { this.actual = full; });
        return;
      }
      const { renderMarkdown } = await import("./editor-markdown");
      if (signal.aborted) return;
      const images: { file: string; alt: string; placeholder: HTMLElement }[] = [];
      const source = view!.state.doc.toString();
      loading.remove();
      await renderMarkdown(article, source, {
        highlight, signal,
        link: (raw, label) => link(raw, label, path, open, signal),
        image: (raw, alt) => {
          const file = localPath(path, raw);
          if (!file || !(raster.test(file) || vector.test(file)) || images.length >= 16) return null;
          const placeholder = document.createElement("span");
          placeholder.textContent = alt || raw;
          images.push({ file, alt, placeholder });
          return placeholder;
        },
      });
      if (signal.aborted) return;
      if (this.position && this.position.top >= 0) article.scrollTop = this.position.top;
      else if (from) {
        let target: HTMLElement | undefined;
        for (const block of article.querySelectorAll<HTMLElement>(":scope > [data-from]")) {
          if (Number(block.dataset.from) > from) break;
          target = block;
        }
        if (target) article.scrollTop = target.offsetTop;
      }
      this.start = article.scrollTop;
      article.removeAttribute("aria-busy");
      // One IPC response and decoder at a time. Stop requesting once over budget.
      const budget = { bytes: 16 * 1024 * 1024, pixels: 32 * 1024 * 1024 };
      for (const { file, alt, placeholder } of images) {
        if (signal.aborted || budget.bytes <= 0 || budget.pixels <= 0) break;
        try {
          const { image } = await picture(worktreeId, file, signal, budget);
          image.alt = alt;
          if (!signal.aborted) placeholder.replaceWith(image);
        } catch { /* The original description remains readable. */ }
      }
    } catch (error) {
      if (signal.aborted) return;
      if (text) {
        const plain = document.createElement("pre");
        plain.className = "md-plain";
        plain.textContent = view!.state.doc.toString();
        article.replaceChildren(plain);
      } else {
        const key = isFault(error) && error.code === "fileTooLarge" ? "editorImageLimit" : "editorImageFailed";
        loading.dataset.t = key;
        loading.textContent = t[key];
      }
    } finally {
      article.removeAttribute("aria-busy");
    }
  }
}
