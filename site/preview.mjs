import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const defaultRoot = fileURLToPath(new URL("./dist", import.meta.url));
const types = {
  ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8", ".xml": "application/xml",
  ".json": "application/json", ".txt": "text/plain; charset=utf-8",
  ".webp": "image/webp", ".jpg": "image/jpeg",
};

export async function preview(port = 0, out = process.env.MOSSBAND_SITE_OUT ?? defaultRoot) {
  const root = resolve(out);
  const server = createServer(async (request, response) => {
    try {
      const { pathname } = new URL(request.url, "http://localhost");
      const local = decodeURIComponent(pathname.replace(/^\/MossBand(?=\/)/, ""));
      let file = resolve(root, "." + local);
      if (!file.startsWith(root + sep) && file !== root) return response.writeHead(404).end();
      let status = 200;
      const entry = await stat(file).catch(() => null);
      if (entry?.isDirectory()) file = join(file, "index.html");
      if (!entry) {
        file = join(root, "404.html");
        status = 404;
      }
      const data = await readFile(file);
      const ext = extname(file);
      const gzip = request.headers["accept-encoding"]?.includes("gzip") && [".html", ".css", ".js", ".json", ".xml", ".txt"].includes(ext);
      const content = gzip ? gzipSync(data) : data;
      response.writeHead(status, { "content-type": types[ext] ?? "application/octet-stream", "content-length": content.length,
        "cache-control": "no-store", "x-content-type-options": "nosniff", ...(gzip ? { "content-encoding": "gzip" } : {}) });
      response.end(request.method === "HEAD" ? undefined : content);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise((ok, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", ok); });
  return { server, origin: "http://127.0.0.1:" + server.address().port };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { origin } = await preview(Number(process.argv[2] ?? 4173));
  console.log(origin);
}
