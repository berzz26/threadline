import preact from "@preact/preset-vite";
import { defineConfig } from "vite";

// In development the Bun server (server/index.ts) owns the data; Vite proxies to it.
const api = process.env.PAPERS_API ?? "http://localhost:4600";
export default defineConfig({
  plugins: [preact()],
  server: { port: 4610, strictPort: true, proxy: { "/api": api, "/tiles": api, "/m": api, "/lens": api, "/mcp": api } },
  build: { target: "es2022", sourcemap: true },
});
