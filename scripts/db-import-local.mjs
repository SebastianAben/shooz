#!/usr/bin/env node
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const rootDir = resolve(fileURLToPath(new URL("..", import.meta.url)));

const server = await createServer({
  configFile: false,
  logLevel: "error",
  server: { middlewareMode: true },
  appType: "custom",
  resolve: {
    alias: {
      "@": resolve(rootDir, "src"),
    },
  },
});

try {
  const mod = await server.ssrLoadModule("/src/db/importLocal.ts");
  await mod.runImportLocalCli(process.argv.slice(2));
} catch (error) {
  console.error(
    "Failed to import local data:",
    error instanceof Error ? error.message : "Unexpected error"
  );
  process.exitCode = 1;
} finally {
  await server.close();
}
