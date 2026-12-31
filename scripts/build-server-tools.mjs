#!/usr/bin/env node
// Packs src/server/tools.ts and everything it needs into dist/tools.mjs for the server image.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

await build({
  configFile: false,
  root,
  logLevel: "warn",
  publicDir: false,
  resolve: { alias: { "@": resolve(root, "src") } },
  ssr: { noExternal: true, external: ["pg-native"] },
  build: {
    ssr: "src/server/tools.ts",
    outDir: "dist",
    target: "node22",
    rolldownOptions: { output: { entryFileNames: "tools.mjs" } },
  },
});
