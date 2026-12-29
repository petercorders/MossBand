import { build } from "vite";
import { join } from "node:path";

export async function buildDemo(root, outDir, licence) {
  const appEntry = '<script type="module" src="/src/main.ts"></script>';
  const demoEntry = '<script type="module" src="/site/demo.ts"></script>';
  const policy = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; " +
    "font-src 'none'; connect-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'; worker-src 'self' blob:";
  const noticesId = "\0mossband-demo-notices";
  await build({
    root,
    configFile: false,
    publicDir: false,
    base: "./",
    plugins: [{
      name: "mossband-browser-demo",
      transformIndexHtml: {
        order: "pre",
        handler(html) {
          if (!html.includes(appEntry)) throw new Error("The Mossband app entry point changed");
          return html.replace(appEntry, demoEntry).replace('<meta charset="UTF-8" />',
            '<meta charset="UTF-8"><meta name="robots" content="noindex">' +
            '<link rel="icon" href="../assets/icon.webp">' +
            '<meta http-equiv="Content-Security-Policy" content="' + policy + '">');
        },
      },
      resolveId(id) {
        if (id === "./third-party-notices.json") return noticesId;
      },
      load(id) {
        if (id !== noticesId) return;
        // The browser showcase carries Mossband's own licence here. The website
        // links to the full desktop app notice audit and original sources.
        const entries = [{ kind: "", name: "Mossband", version: "", license: "MIT", selectedLicense: "MIT",
          missing: [], sources: [], documents: [{ name: "LICENSE", id: "mit" }] }];
        return "export const entries = " + JSON.stringify(entries) + "; export const texts = {mit:" + JSON.stringify(licence) + "};";
      },
    }],
    build: {
      outDir,
      emptyOutDir: true,
      chunkSizeWarningLimit: 750,
      rollupOptions: {
        input: join(root, "index.html"),
        output: { manualChunks(id) {
          if (id.includes("/node_modules/three/")) return "three";
          if (id.includes("/node_modules/@xterm/")) return "xterm";
        } },
      },
    },
  });
}
