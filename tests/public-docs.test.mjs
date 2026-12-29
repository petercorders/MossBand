import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import test from "node:test";

const root = resolve(import.meta.dirname, "..");
const documents = [
  "README.md", "docs/readme/README.ko.md", "docs/guide.md", "docs/guide.en.md",
  "docs/development.md", ".github/CONTRIBUTING.md", ".github/SECURITY.md",
  ".github/pull_request_template.md",
  ...readdirSync(resolve(root, ".github/ISSUE_TEMPLATE")).map(name => ".github/ISSUE_TEMPLATE/" + name),
];

function prose(file) {
  return readFileSync(file, "utf8")
    .replace(/^```.*?^```[ \t]*$/gms, "")
    .replace(/`[^`\n]*`/g, "");
}

// The public docs use inline Markdown links and HTML for the README pictures and navigation.
function* links(source) {
  for (const match of source.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) yield match[1];
  for (const [, attr, value] of source.matchAll(/\b(href|src|srcset)\s*=\s*["']([^"']+)["']/gi)) {
    if (attr.toLowerCase() === "srcset") {
      for (const item of value.split(",")) yield item.trim().split(/\s+/)[0];
    } else yield value;
  }
}

test("public documentation links, headings and images resolve locally", () => {
  const missing = [];
  for (const doc of documents) {
    const file = resolve(root, doc);
    for (const link of links(prose(file))) {
      if (/^(?:[a-z][\w+.-]*:|\/\/)/i.test(link)) continue;
      const [url, fragment] = link.split("#");
      const path = decodeURIComponent(url.split("?")[0]);
      const target = path ? resolve(dirname(file), path) : file;
      if (relative(root, target).startsWith("..") || !statSync(target, { throwIfNoEntry: false })?.isFile()) {
        missing.push(doc + " → " + link);
      } else if (fragment && target.endsWith(".md")) {
        // Match the simple ATX headings used as anchors here, including Korean.
        const headings = [...prose(target).matchAll(/^#{1,6} +(.+)$/gm)].map(([, title]) =>
          title.trim().toLowerCase().replace(/[^\p{L}\p{N}_ -]/gu, "").replaceAll(" ", "-"));
        if (!headings.includes(decodeURIComponent(fragment))) missing.push(doc + " → " + link);
      }
    }
  }
  assert.deepEqual(missing, []);
});
