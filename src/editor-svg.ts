// Never hand the input to an HTML or XML parser, even in a detached document.
// Recognize a small static drawing language and emit new, self-contained XML.
// No entities, CSS, URL paints, namespaces, references, fonts or animation.
const elements = new Set(["g", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "title", "desc", "text", "tspan"]);
const lengths = new Set(["x", "y", "width", "height", "cx", "cy", "r", "rx", "ry", "x1", "y1", "x2", "y2",
  "opacity", "stroke-width", "stroke-opacity", "fill-opacity", "stroke-miterlimit", "font-size"]);
const words = new Set(["stroke-linecap", "stroke-linejoin", "fill-rule", "text-anchor", "font-weight", "preserveAspectRatio"]);
const namespace = "http://www.w3.org/2000/svg";
const number = /[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?/gi;
export const svgByteLimit = 256 * 1024;

function permitted(name: string, value: string) {
  if (lengths.has(name)) return /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:px|%)?$/.test(value);
  if (words.has(name)) return /^[\w -]+$/.test(value);
  if (name === "fill" || name === "stroke" || name === "color") {
    return /^(?:#[\da-f]{3,8}|[a-z]+|rgba?\([\d.,% ]+\))$/i.test(value);
  }
  if (name === "d") return /^[mlhvcsqtaze\d.,+\s-]*$/i.test(value);
  if (name === "points") return /^[e\d.,+\s-]*$/i.test(value);
  if (name === "transform") return value.length <= 256 &&
    /^(?:(?:translate|scale|rotate|matrix|skewX|skewY)\([e\d.,+\s-]+\)[ ,]*)+$/i.test(value);
  return false;
}

function reject(): never { throw new Error(); }

export function staticSvg(input: string) {
  if (input.length > svgByteLimit) reject();
  const source = input.trim().replace(/^<\?xml\s+[^<>?]*\?>/, "");
  const token = /<!--[\s\S]*?-->|<\/([a-z]+)\s*>|<([a-z]+)|[^<]+/iy;
  const attribute = /\s+([\w-]+)\s*=\s*(?:"([^"<&]*)"|'([^'<&]*)')/y;
  const end = /\s*(\/?)>/y;
  const stack: string[] = [];
  const output: string[] = [];
  let width = 0, height = 0, count = 0, position = 0, coordinates = 0, textLength = 0;
  while (position < source.length) {
    token.lastIndex = position;
    const part = token.exec(source) ?? reject();
    position = token.lastIndex;
    if (part[0].startsWith("<!--")) continue;
    if (part[1]) {
      if (stack.pop() !== part[1]) reject();
      output.push("</" + part[1] + ">");
      continue;
    }
    const tag = part[2];
    if (!tag) {
      if (part[0].trim()) {
        if (!["title", "desc", "text", "tspan"].includes(stack.at(-1) ?? "")) reject();
        if ((textLength += part[0].length) > 4096) reject();
        output.push(part[0].replace(/&(?!(?:amp|lt|gt|quot|apos);)/g, "&amp;").replaceAll(">", "&gt;"));
      }
      continue;
    }
    const root = !stack.length;
    if (++count > 1024 || stack.length >= 32 || (root ? count !== 1 || tag !== "svg" : !elements.has(tag))) reject();
    output.push("<" + tag);
    const attributes = new Map<string, string>();
    for (;;) {
      attribute.lastIndex = position;
      const match = attribute.exec(source);
      if (!match) break;
      position = attribute.lastIndex;
      const name = match[1], value = (match[2] ?? match[3]).trim();
      if (attributes.has(name) || value.length > 32768) reject();
      attributes.set(name, value);
      if (root && (name === "width" || name === "height" || name === "viewBox" ||
          (name === "xmlns" && value === namespace) || (name === "version" && /^[\d.]+$/.test(value)))) continue;
      if (!permitted(name, value)) reject();
      if (lengths.has(name) || name === "d" || name === "points" || name === "transform") {
        for (const match of value.matchAll(number)) {
          if (++coordinates > 8192 || Math.abs(Number(match[0])) > 1e6) reject();
        }
      }
      output.push(" " + name + '="' + value.replaceAll('"', "&quot;") + '"');
    }
    if (root) {
      const box = attributes.get("viewBox")?.split(/[\s,]+/).map(Number);
      if (box) {
        if (box.length !== 4 || !box.every((part) => Math.abs(part) <= 1e6) || box[2] < 1 || box[3] < 1) reject();
        output.push(' viewBox="' + box.join(" ") + '"');
      }
      const dimension = (name: string, fallback?: number) => {
        const value = attributes.get(name);
        const size = value === undefined || value === "100%" ? fallback : Number(value.replace(/px$/, ""));
        if (!size || size <= 0 || size > 8192) reject();
        return Math.ceil(size);
      };
      width = dimension("width", box?.[2]);
      height = dimension("height", box?.[3]);
      if (width * height > 16_777_216) reject();
      output.push(' xmlns="' + namespace + '" width="' + width + '" height="' + height + '"');
    }
    end.lastIndex = position;
    const close = end.exec(source) ?? reject();
    position = end.lastIndex;
    if (!close[1]) stack.push(tag);
    output.push(close[1] + ">");
  }
  if (stack.length || !count) reject();
  return { bytes: new TextEncoder().encode(output.join("")), pixels: width * height };
}
