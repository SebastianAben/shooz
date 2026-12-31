import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  test: {
    environment: "jsdom",
    // A DATABASE_URL from the shell must never point the tests at real data.
    env: { DATABASE_URL: "" },
    globals: false,
    // The pixel scans take seconds each when all files run at once.
    testTimeout: 90_000,
    // The PostgreSQL test files wait for each other in beforeAll: all of them together need more
    // than two minutes, and longer on a busy machine.
    hookTimeout: 600_000,
    include: ["tests/**/*.test.{ts,tsx}", "src/**/*.test.{ts,tsx}"],
    exclude: ["node_modules", ".next"],
  },
});
