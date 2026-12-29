import { parser, Strikethrough, Table } from "@lezer/markdown";
import { posix } from "node:path";
import { canonical, github, route } from "./config.mjs";
import { escape } from "./html.mjs";
import { updaterArtifact } from "./releases.mjs";

const markdown = parser.configure([Table, Strikethrough]);
const inlineTags = { Emphasis: "em", StrongEmphasis: "strong", InlineCode: "code", Strikethrough: "del" };
const containers = { Paragraph: "p", BulletList: "ul", OrderedList: "ol", ListItem: "li", Blockquote: "blockquote" };

export function headingId(title) {
  return title.trim().toLowerCase().replace(/[^\p{L}\p{N}_ -]/gu, "").replaceAll(" ", "-");
}

export function markdownHTML(source, ctx, file, { skipTitle = true, remoteLinks = false } = {}) {
  const tree = markdown.parse(source).topNode;
  const children = function* (node) {
    for (let child = node.firstChild; child; child = child.nextSibling) yield child;
  };
  const raw = node => source.slice(node.from, node.to);
  const wrap = (tag, body, attrs = "") => "<" + tag + attrs + ">" + body + "</" + tag + ">";
  const slugCounts = new Map();

  function dest(url, image = false) {
    if (url === canonical + route("en", "download")) return ctx.href("download", "en");
    if (url === canonical + route("ko", "download")) return ctx.href("download", "ko");
    if (/^https?:\/\//i.test(url)) {
      if (image) return "";
      try {
        const path = decodeURIComponent(new URL(url).pathname);
        return updaterArtifact(path) ? "" : url;
      } catch {
        return "";
      }
    }
    if (url.startsWith("#")) return remoteLinks ? "" : url;
    if (remoteLinks || !file || /^[a-z]+:|^\/|^\\/i.test(url)) return "";
    const [name, section] = url.split("#");
    const target = posix.normalize(posix.join(posix.dirname(file), name));
    if (target.startsWith("../")) throw new Error("Markdown link leaves the repository: " + url);
    if (image) {
      if (!/^docs\/assets\/readme\/(?:en\/)?[\w-]+\.webp$/.test(target)) {
        throw new Error("Unknown guide image: " + target);
      }
      const locale = target.includes("/en/") ? "en" : "ko";
      return ctx.asset(locale + "/" + posix.basename(target));
    }
    if (target === "docs/guide.en.md") return ctx.href("docs", "en");
    if (target === "docs/guide.md") return ctx.href("docs", "ko");
    if (target === "LICENSE") return ctx.href("license");
    if (target === "README.md" && section === "privacy") return ctx.href("privacy", "en");
    if (target.endsWith("README.ko.md") && section === "개인정보") return ctx.href("privacy", "ko");
    return github + "/blob/main/" + target + (section ? "#" + section : "");
  }

  function inline(part) {
    let result = "", position = part.from;
    for (const child of children(part)) {
      result += escape(source.slice(position, child.from));
      position = child.to;
      if (Object.hasOwn(inlineTags, child.name)) {
        result += wrap(inlineTags[child.name], inline(child));
      } else if (["Link", "Image", "Autolink"].includes(child.name)) {
        const urlNode = child.getChild("URL");
        if (!urlNode) {
          result += escape(raw(child));
          continue;
        }
        const url = raw(urlNode).replace(/^<(.+)>$/, "$1");
        const marks = child.getChildren("LinkMark");
        const label = marks.length > 1 ? source.slice(marks[0].to, marks[1].from) : url;
        const image = child.name === "Image";
        const link = dest(url, image);
        result += !link ? escape(label) : image ? '<img src="' + escape(link) + '" alt="' + escape(label) +
          '" loading="lazy" decoding="async">' : wrap("a", escape(label), ' href="' + escape(link) + '"');
      } else if (child.name === "HardBreak") {
        result += "<br>";
      } else if (child.name === "Escape") {
        result += escape(raw(child).slice(1));
      } else if (!["HeaderMark", "CodeMark", "EmphasisMark", "StrikethroughMark", "QuoteMark"].includes(child.name)) {
        result += escape(raw(child));
      }
    }
    return result + escape(source.slice(position, part.to));
  }

  function block(node) {
    if (node.name === "ListMark" || node.name === "QuoteMark") return "";
    if (node.name === "Paragraph") return wrap("p", inline(node));
    if (Object.hasOwn(containers, node.name)) {
      const start = node.name === "OrderedList" ? parseInt(raw(node), 10) : 1;
      return wrap(containers[node.name], Array.from(children(node), block).join(""), start > 1 ? ' start="' + start + '"' : "");
    }
    if (node.name === "FencedCode" || node.name === "CodeBlock") {
      return wrap("pre", wrap("code", escape(node.getChildren("CodeText").map(raw).join("\n"))));
    }
    if (node.name === "HorizontalRule") return "<hr>";
    if (node.name === "Table") {
      const rows = [...children(node)].filter(row => row.name === "TableHeader" || row.name === "TableRow");
      function row(part, header) {
        const tag = header ? "th" : "td";
        let previousDelimiter = false;
        const cells = [];
        for (const cell of children(part)) {
          if (cell.name === "TableCell") cells.push(inline(cell));
          else if (cell.name === "TableDelimiter" && previousDelimiter) cells.push("");
          previousDelimiter = cell.name === "TableDelimiter";
        }
        return wrap("tr", cells.map(value => wrap(tag, value, header ? ' scope="col"' : "")).join(""));
      }
      return '<div class="table-scroll" tabindex="0" role="region" aria-label="' + ctx.text(["Markdown table", "Markdown 표"]) + '">' +
        wrap("table", wrap("thead", row(rows[0], true)) + wrap("tbody", rows.slice(1).map(part => row(part, false)).join(""))) + "</div>";
    }
    const heading = /^(?:ATX|Setext)Heading([1-6])$/.exec(node.name);
    if (heading) {
      const level = Number(heading[1]);
      if (level === 1 && skipTitle) return "";
      const label = inline(node).trim();
      const slug = headingId(label.replace(/<[^>]+>|&(?:amp|lt|gt|quot|#39);/g, ""));
      const count = slugCounts.get(slug) ?? 0;
      slugCounts.set(slug, count + 1);
      const id = slug + (count ? "-" + count : "");
      return wrap("h" + Math.max(remoteLinks ? 3 : 2, level), label, id && !remoteLinks ? ' id="' + escape(id) + '"' : "");
    }
    return wrap("p", escape(raw(node)));
  }

  return Array.from(children(tree), block).join("\n");
}
