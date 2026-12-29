import assert from "node:assert/strict";
import { test } from "node:test";
import { localPath, webLink } from "../src/editor-links.ts";
import { parseMarkdown } from "../src/editor-markdown-parser.ts";
import { staticSvg } from "../src/editor-svg.ts";

test("local destinations are decoded once and cannot leave the repository", () => {
  const source = "안내/기록.md";
  assert.equal(localPath(source, "../그림/%EC%88%B2.svg#그림"), "그림/숲.svg");
  assert.equal(localPath(source, "%252e%252e/사진.png"), "안내/%2e%2e/사진.png");
  for (const path of ["../../사진.png", "%2e%2e/%2e%2e/사진.png", "%2f사진.png", "//host/p.png",
    "C:%5c사진.png", "file:///tmp/사진.png", "그림%00.png", "그림%ZZ.png"]) {
    assert.equal(localPath(source, path), undefined, path);
  }
});

test("web destinations must specify HTTP or HTTPS without credentials", () => {
  assert.equal(webLink("HTTPS://Example.org/한글"), "https://example.org/%ED%95%9C%EA%B8%80");
  for (const url of ["//example.org", "https:example.org", "https:///test", "http://user:pass@127.0.0.1", "https://@example.org",
    "https://exam\nple.org", "https://example.org\\abc", "javascript:noop", "ftp://example.org"]) {
    assert.equal(webLink(url), undefined, url);
  }
});

test("the static SVG subset rebuilds only its drawing with fixed pixel dimensions", () => {
  const result = staticSvg('<svg viewBox="0 0 40 30"><title>숲 &amp; 나루</title><rect width="40" height="30" fill="#347a51"/></svg>');
  assert.equal(result.pixels, 1200);
  assert.equal(new TextDecoder().decode(result.bytes),
    '<svg viewBox="0 0 40 30" xmlns="http://www.w3.org/2000/svg" width="40" height="30"><title>숲 &amp; 나루</title><rect width="40" height="30" fill="#347a51"/></svg>');
});

const drawing = (content, attrs = 'width="12" height="12"') => `<svg ${attrs}>${content}</svg>`;

for (const [category, source] of Object.entries({
  script: drawing("<script>0</script>"),
  event: drawing('<rect onload="0"/>'),
  CSS: drawing('<style>@import "/fixture.css";</style>'),
  font: drawing('<text font-family="external">숲</text>'),
  network: drawing('<image href="https://example.invalid/fixture.png"/>'),
  reference: drawing('<use href="#ref"/>'),
  paint: drawing('<path fill="url(/fixture.svg#ink)"/>'),
  entity: '<!DOCTYPE svg SYSTEM "/fixture.dtd">' + drawing(""),
  foreign: drawing('<foreignObject><div>text</div></foreignObject>'),
  depth: drawing("<g>".repeat(40) + "</g>".repeat(40)),
  elements: drawing("<g/>".repeat(1024)),
  aspect: drawing("", 'viewBox="0 0 0.001 20"'),
  side: drawing("", 'width="8193" height="1"'),
  pixels: drawing("", 'width="4096" height="4097"'),
  coordinates: drawing('<path d="M' + "0 ".repeat(8193) + '"/>'),
  text: drawing("<title>" + "가".repeat(4097) + "</title>"),
  size: drawing("<!--" + "가".repeat(256 * 1024) + "-->"),
})) {
  test(`static SVG rejects ${category}`, () => assert.throws(() => staticSvg(source)));
}

test("Markdown bounds deeply nested containers and keeps small ones", () => {
  assert.equal(parseMarkdown("> ".repeat(40) + "깊은 인용"), null);
  assert.equal(parseMarkdown("-    ".repeat(30) + "깊은 목록"), null);
  assert.equal(parseMarkdown("> > 인용")?.[0].name, "Blockquote");
  assert.equal(parseMarkdown("*word* ".repeat(1000))?.[0].name, "Literal");
});
