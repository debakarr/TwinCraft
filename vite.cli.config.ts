import { defineConfig, type Plugin } from "vite";
import path from "node:path";
import { readFileSync } from "node:fs";

const pkg = JSON.parse(readFileSync(path.resolve(__dirname, "package.json"), "utf8")) as {
  version: string;
};

const FORBIDDEN_PACKAGES = new Set([
  "react",
  "react-dom",
  "react/jsx-runtime",
  "react/jsx-dev-runtime",
  "electron",
  "lucide-react",
  "zustand",
]);

const FORBIDDEN_PATH_SEGMENTS = [
  `${path.sep}src${path.sep}views${path.sep}`,
  `${path.sep}src${path.sep}components${path.sep}`,
  `${path.sep}src${path.sep}stores${path.sep}`,
];

/**
 * Ensures the headless CLI bundle remains strictly free of React, Electron,
 * DOM UI components, Zustand stores, and inline Web Worker blobs.
 */
const cliPurityPlugin: Plugin = {
  name: "twincraft-cli-purity",
  enforce: "pre",
  resolveId(source, importer) {
    if (source.includes("?worker")) {
      return "\0cli-no-worker";
    }
    if (FORBIDDEN_PACKAGES.has(source)) {
      throw new Error(
        `Headless CLI must not import "${source}" (imported from "${importer ?? "unknown"}").`
      );
    }
    return null;
  },
  load(id) {
    if (id === "\0cli-no-worker") {
      return "export default undefined;";
    }
    for (const seg of FORBIDDEN_PATH_SEGMENTS) {
      if (id.includes(seg)) {
        throw new Error(`Headless CLI must not bundle UI/store module "${id}".`);
      }
    }
    return null;
  },
};

export default defineConfig({
  plugins: [cliPurityPlugin],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  build: {
    outDir: "dist-cli",
    emptyOutDir: true,
    target: "node22",
    sourcemap: true,
    minify: false,
    lib: {
      entry: path.resolve(__dirname, "src/cli/index.ts"),
      formats: ["es"],
      fileName: () => "index.mjs",
    },
    rollupOptions: {
      external: [/^node:/],
      output: {
        codeSplitting: false,
      },
    },
  },
});
