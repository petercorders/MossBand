import type { Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { Highlighter } from "@lezer/highlight";
import { invoke } from "@tauri-apps/api/core";
import { localPath, webLink } from "./editor-links";
import { labelPicture, picture, raster, showPicture, vector } from "./editor-picture";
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
  if (web) {
    const destination = document.createElement("small");
    destination.textContent = new URL(web).host;
    destination.setAttribute("aria-hidden", "true");
    control.append(destination);
  }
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
  private position?: { doc: Text; from: number; delta: number };
  private restoredTop?: number;
  private scroll = { top: 0, left: 0 };
  private controller?: AbortController;
  private element?: HTMLElement;

  focus() {
    this.element?.focus({ preventScroll: true });
  }

  relabel(path: string) {
    if (!this.element) return;
    const loading = this.element.querySelector<HTMLElement>("[data-preview-loading]");
    if (loading) loading.textContent = t.editorReading(path);
    if (this.element.classList.contains("editor-picture")) labelPicture(this.element);
  }

  hide(view?: EditorView) {
    const article = this.element;
    // While images are loading, a restored offset can still point beyond its placeholder.
    if (view && article?.classList.contains("editor-reading") && article.firstElementChild?.hasAttribute("data-from") &&
        (this.position?.doc !== view.state.doc || article.scrollTop !== this.restoredTop)) {
      const top = article.scrollTop;
      const block = top ? this.blockAt(article, top) : undefined;
      this.position = {
        doc: view.state.doc, from: Number(block?.dataset.from ?? 0), delta: block ? top - this.blockTop(block) : 0,
      };
    }
    this.restoredTop = undefined;
    this.controller?.abort();
    this.controller = undefined;
    this.element = undefined;
    article?.remove();
    if (view) {
      view.dom.hidden = false;
      view.scrollDOM.scrollTo(this.scroll);
      view.requestMeasure();
    }
  }

  private blockTop(block: HTMLElement) {
    const group = block.parentElement;
    return block.offsetTop + (group?.classList.contains("md-chunk") ? group.offsetTop : 0);
  }

  private blockAt(article: HTMLElement, top: number): HTMLElement | undefined {
    const blocks = article.querySelectorAll<HTMLElement>(":scope > [data-from]");
    let low = 0, high = blocks.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (blocks[mid].offsetTop <= top + 1) low = mid + 1;
      else high = mid;
    }
    const block = blocks[Math.max(0, low - 1)];
    if (block?.classList.contains("md-chunk")) return this.blockAt(block, top - block.offsetTop) ?? block;
    return block;
  }

  async show(panel: HTMLElement, view: EditorView | undefined, worktreeId: string, path: string,
    highlight: Highlighter, open: (path: string) => void, scroll?: { top: number; left: number }) {
    const controller = this.controller = new AbortController();
    const { signal } = controller;
    const article = this.element = document.createElement("article");
    const text = markdown.test(path);
    article.className = text ? "editor-reading" : "editor-picture";
    article.setAttribute("aria-label", path);
    article.setAttribute("aria-busy", "true");
    article.tabIndex = 0;
    const loading = document.createElement("p");
    loading.dataset.previewLoading = "";
    loading.textContent = t.editorReading(path);
    article.append(loading);
    let from = 0;
    let delta = 0;
    if (view) {
      if (this.position?.doc === view.state.doc) {
        ({ from, delta } = this.position);
      } else if (scroll?.top) {
        from = view.lineBlockAtHeight(scroll.top).from;
      }
      this.scroll = scroll ?? { top: 0, left: 0 };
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
        image: (raw, alt, literal) => {
          const file = localPath(path, raw);
          if (!file || !(raster.test(file) || vector.test(file)) || images.length >= 16) return null;
          const placeholder = document.createElement("span");
          placeholder.textContent = literal;
          images.push({ file, alt, placeholder });
          return placeholder;
        },
      });
      if (signal.aborted) return;
      let target: HTMLElement | undefined;
      if (from || delta) {
        for (const block of article.querySelectorAll<HTMLElement>(":scope > [data-from], .md-chunk > [data-from]")) {
          if (Number(block.dataset.from) > from) break;
          target = block;
        }
      }
      if (target) {
        article.scrollTop = this.blockTop(target) + delta;
        this.restoredTop = article.scrollTop;
      }
      // One IPC response and decoder at a time. Stop requesting once over budget.
      const budget = { bytes: 16 * 1024 * 1024, pixels: 32 * 1024 * 1024 };
      for (const { file, alt, placeholder } of images) {
        if (signal.aborted || budget.bytes <= 0 || budget.pixels <= 0) break;
        try {
          const { image } = await picture(worktreeId, file, signal, budget);
          image.alt = alt;
          if (!signal.aborted) {
            const top = article.scrollTop;
            // A saved position inside an image can land past its short placeholder.
            // Keep that source block until the reader scrolls away from the restored position.
            const restoring = top === this.restoredTop;
            const anchor = restoring ? target : top > 0 ? this.blockAt(article, top) : undefined;
            const offset = restoring ? delta : anchor ? top - this.blockTop(anchor) : 0;
            placeholder.replaceWith(image);
            if (anchor) article.scrollTop = this.blockTop(anchor) + offset;
            this.restoredTop = restoring ? article.scrollTop : undefined;
          }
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
        const key = isFault(error) && error.code === "fileTooLarge"
          ? (vector.test(path) ? "editorSvgLimit" : "editorImageLimit")
          : "editorImageFailed";
        loading.dataset.t = key;
        delete loading.dataset.previewLoading;
        const message = key === "editorSvgLimit" ? t.editorSvgLimit :
          key === "editorImageLimit" ? t.editorImageLimit : t.editorImageFailed;
        loading.textContent = message;
      }
    } finally {
      if (this.controller === controller) this.restoredTop = undefined;
      article.removeAttribute("aria-busy");
    }
  }
}
