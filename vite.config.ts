import { defineConfig } from "vitest/config";
import type { Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "path";
import { readFileSync } from "fs";

const pkg = JSON.parse(readFileSync(path.resolve(__dirname, "package.json"), "utf8")) as { version: string };

/**
 * Production Content-Security-Policy, injected at build time only (the dev
 * server needs inline scripts for React Fast Refresh). Everything is bundled
 * locally, so nothing remote is ever allowed; blob: covers file downloads.
 */
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "worker-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

const cspPlugin: Plugin = {
  name: "twincraft-csp",
  apply: "build",
  transformIndexHtml: () => [
    {
      tag: "meta",
      attrs: { "http-equiv": "Content-Security-Policy", content: CSP },
      injectTo: "head",
    },
  ],
};

export default defineConfig({
  // Relative base so the built index.html works under Electron's file:// protocol.
  // With the default "/", assets resolve to file:///assets/... and the window is blank.
  base: "./",
  plugins: [react(), tailwindcss(), cspPlugin],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    __BUILD_DATE__: JSON.stringify(new Date().toISOString().slice(0, 10)),
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
    dedupe: ["react", "react-dom"],
  },
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
  },
  build: {
    target: "es2022",
    sourcemap: true,
  },
  test: {
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    // Shared CI runners are slower than a dev machine; the 1 GiB streaming test needs headroom.
    testTimeout: process.env.CI ? 30_000 : 5_000,
  },
});
