import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  root: "src/web",
  plugins: [react()],
  build: { outDir: "../../dist/web", emptyOutDir: true },
  server: {
    port: 5173,
    // "^/api/": a bare "/api" is a prefix, and would also send the module /api.ts to the hub, which answers with index.html (a blank page)
    proxy: { "^/api/": "http://localhost:8787", "/auth": "http://localhost:8787" },
  },
});
