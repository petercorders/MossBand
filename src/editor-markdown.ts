import { syntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { highlightTree, type Highlighter } from "@lezer/highlight";
import { loadEditorLanguage } from "./editor-language";
import { parseMarkdown, type Part } from "./editor-markdown-parser";

interface Options {
  highlight: Highlighter;
  link: (url: string, label: string) => HTMLElement | null;
  image: (url: string, alt: string, literal: string) => HTMLElement | null;
  signal: AbortSignal;
}

// A single Lezer advance can consume a whole paragraph. Isolate that work
// and terminate it on tab changes, timeouts and switches back to editing.
async function parse(source: string, signal: AbortSignal): Promise<Part[] | null> {
  if (source.length > 256 * 1024) return null;
  // Some WebViews cannot start a worker on a custom app scheme. Bound both
  // paragraph length and delimiter work before parsing on the UI thread.
  function local() {
    if (source.length > 64 * 1024 || source.split(/\n\n/).some((p) =>
      p.length > 8192 || (p.match(/[<>`*~_\[\]|]/g)?.length ?? 0) > 512)) return null;
    return parseMarkdown(source);
  }
  if (source.length <= 2048) return local();
  let worker: Worker;
  try {
    worker = new Worker(new URL("./editor-markdown-worker.ts", import.meta.url), { type: "module" });
  } catch {
    return local();
  }
  return new Promise((resolve) => {
    function finish(result: Part[] | null) {
      clearTimeout(timeout);
      signal.removeEventListener("abort", cancel);
      worker.terminate();
      resolve(result);
    }
    const cancel = () => finish(null);
    const timeout = setTimeout(cancel, 1500);
    signal.addEventListener("abort", cancel, { once: true });
    worker.onmessage = (event) => finish(event.data);
    worker.onerror = (event) => {
      event.preventDefault();
      finish(signal.aborted ? null : local());
    };
    try { worker.postMessage(source); } catch { finish(local()); }
  });
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, from: number) {
  const block = document.createElement(tag);
  block.dataset.from = String(from);
  return block;
}

function plain(fragment: DocumentFragment, source: string) {
  for (let from = 0; from < source.length;) {
    const chunk = element("pre", from);
    chunk.className = "md-plain";
    const newline = source.slice(from + 2048, from + 4096).indexOf("\n");
    let to = newline < 0 ? Math.min(from + 4096, source.length) : from + 2049 + newline;
    if (to < source.length && /[\uD800-\uDBFF]/.test(source[to - 1])) to--;
    chunk.textContent = source.slice(from, to);
    fragment.append(chunk);
    from = to;
  }
}

const aliases = new Map(Object.entries({
  javascript: "js", typescript: "ts", python: "py", rust: "rs", shell: "sh",
  kotlin: "kt", "c++": "cpp", markdown: "md",
}));

async function colorCode(code: HTMLElement, info: string, options: Options) {
  const name = info.split(/\s+/, 1)[0].toLowerCase();
  const file = name === "dockerfile" ? name : `code.${aliases.get(name) ?? name}`;
  const extension = await loadEditorLanguage(file);
  if (!extension || options.signal.aborted) return;
  const text = code.textContent ?? "";
  const tree = syntaxTree(EditorState.create({ doc: text, extensions: [extension] }));
  const fragment = document.createDocumentFragment();
  let end = 0;
  highlightTree(tree, options.highlight, (from, to, classes) => {
    if (from > end) fragment.append(text.slice(end, from));
    const span = document.createElement("span");
    span.className = classes;
    span.textContent = text.slice(from, to);
    fragment.append(span);
    end = to;
  });
  fragment.append(text.slice(end));
  code.replaceChildren(fragment);
}

const inlineTags = { Emphasis: "em", StrongEmphasis: "strong", Strikethrough: "del", InlineCode: "code" } as const;
const containers = { Blockquote: "blockquote", BulletList: "ul", OrderedList: "ol", ListItem: "li" } as const;

// Nothing in the document chooses an element name, class, style or attribute.
// Navigation and image loading go through the editor's worktree-aware callbacks.
export async function renderMarkdown(article: HTMLElement, source: string, options: Options) {
  const { signal } = options;
  if (signal.aborted) return;
  const parts = await parse(source, signal);
  if (signal.aborted) return;
  const fragment = document.createDocumentFragment();
  const text = ({ from, to }: Part) => source.slice(from, to);
  const colors: Promise<void>[] = [];
  let remainingCode = 12000;

  function inline(parent: HTMLElement, part: Part) {
    let pos = part.from;
    for (const child of part.children) {
      if (pos < child.from) parent.append(source.slice(pos, child.from));
      pos = child.to;
      if (Object.hasOwn(inlineTags, child.name)) {
        const span = document.createElement(inlineTags[child.name as keyof typeof inlineTags]);
        inline(span, child);
        parent.append(span);
      } else if (child.name === "Link" || child.name === "Image" || child.name === "Autolink") {
        const url = child.children.find((part) => part.name === "URL");
        if (!url) {
          parent.append(text(child));
          continue;
        }
        const dest = text(url).replace(/^<(.+)>$/, "$1");
        const marks = child.children.filter((part) => part.name === "LinkMark");
        const label = marks.length >= 2 ? source.slice(marks[0].to, marks[1].from) || dest : dest;
        const literal = text(child);
        const content = child.name === "Image" ? options.image(dest, label, literal) : options.link(dest, label);
        parent.append(content ?? literal);
      } else if (child.name === "HardBreak") {
        parent.append(document.createElement("br"));
      } else if (child.name === "Escape") {
        parent.append(text(child).slice(1));
      } else if (!["HeaderMark", "QuoteMark", "CodeMark", "EmphasisMark", "StrikethroughMark", "TaskMarker"].includes(child.name)) {
        parent.append(text(child));
      }
    }
    if (pos < part.to) parent.append(source.slice(pos, part.to));
  }

  function table(part: Part) {
    const wrap = element("div", part.from);
    wrap.className = "md-table";
    wrap.tabIndex = 0;
    const grid = document.createElement("table");
    const head = grid.createTHead(), body = grid.createTBody();
    for (const line of part.children) {
      if (line.name !== "TableHeader" && line.name !== "TableRow") continue;
      const header = line.name === "TableHeader";
      const row = (header ? head : body).insertRow();
      row.dataset.from = String(line.from);
      let delimiter = false;
      for (const cell of line.children) {
        const empty = delimiter && cell.name === "TableDelimiter";
        delimiter = cell.name === "TableDelimiter";
        if (!empty && cell.name !== "TableCell") continue;
        const field = document.createElement(header ? "th" : "td");
        if (header) field.scope = "col";
        if (!empty) inline(field, cell);
        row.append(field);
      }
    }
    wrap.append(grid);
    return wrap;
  }

  function block(parent: HTMLElement | DocumentFragment, part: Part) {
    const { name, from, children } = part;
    if (name === "ListMark" || name === "QuoteMark") return;
    if (Object.hasOwn(containers, name)) {
      const group = element(containers[name as keyof typeof containers], from);
      if (group instanceof HTMLOListElement) group.start = parseInt(text(part), 10) || 1;
      for (const child of children) block(group, child);
      parent.append(group);
    } else if (name === "FencedCode" || name === "CodeBlock") {
      const pre = element("pre", from);
      const code = document.createElement("code");
      const info = children.find((p) => p.name === "CodeInfo");
      const value = children.filter((p) => p.name === "CodeText").map(text).join("\n");
      pre.tabIndex = 0;
      code.textContent = value;
      pre.append(code);
      parent.append(pre);
      if (info && colors.length < 12 && value.length <= Math.min(4096, remainingCode)) {
        remainingCode -= value.length;
        // A missing language chunk or parser error leaves all source visible.
        colors.push(colorCode(code, text(info), options).catch(() => {}));
      }
    } else if (name === "Table") {
      parent.append(table(part));
    } else if (name === "HorizontalRule") {
      parent.append(element("hr", from));
    } else if (name === "Task" || name === "Paragraph" || /^(ATX|Setext)Heading[1-6]$/.test(name)) {
      const tag = name.includes("Heading") ? `h${name.at(-1)}` as "h1" : "p";
      const line = element(tag, from);
      if (name === "Task" && parent instanceof HTMLElement) {
        parent.classList.add("md-task");
        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.disabled = true;
        checkbox.checked = source[from + 1] !== " ";
        checkbox.setAttribute("aria-label", source.slice(from + 3, part.to).trim());
        line.append(checkbox);
      }
      inline(line, part);
      parent.append(line);
    } else {
      const literal = element("pre", from);
      literal.className = "md-plain";
      literal.textContent = text(part);
      parent.append(literal);
    }
  }

  if (!parts) plain(fragment, source);
  else {
    let start = performance.now();
    let parent: HTMLElement | DocumentFragment = fragment;
    const groupSize = 32;
    for (const [index, part] of parts.entries()) {
      if (parts.length > 128 && index % groupSize === 0) {
        // Bound offscreen layout and compositing as well as DOM construction.
        const group = element("div", part.from);
        group.className = "md-chunk";
        group.style.setProperty("--md-blocks", String(Math.min(groupSize, parts.length - index)));
        fragment.append(group);
        parent = group;
      }
      block(parent, part);
      if (performance.now() - start > 8) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (signal.aborted) return;
        start = performance.now();
      }
    }
  }
  if (signal.aborted) return;
  article.replaceChildren(fragment);
  await Promise.all(colors);
}
