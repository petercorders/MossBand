import { defineConfig } from "vite";

export default defineConfig({
  server: { host: "127.0.0.1", port: 1420, strictPort: true },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("/node_modules/three/")) return "three";
          if (id.includes("/node_modules/@xterm/")) return "xterm";
        },
      },
    },
    chunkSizeWarningLimit: 750,
  },
});
