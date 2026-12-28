import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import {
  STORAGE_KEYS,
  findStorageKeyDefinition,
} from "@/repositories/local/storageKeys";

const STORAGE_KEY_LITERAL_PATTERN =
  /(["'`])((?:football_krillion:|fk_)[a-zA-Z0-9_:-]+)\1/g;

function walkSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      results.push(...walkSourceFiles(full));
    } else if (entry.endsWith(".ts") || entry.endsWith(".tsx")) {
      results.push(full);
    }
  }
  return results.sort();
}

describe("Browser storage key classification registry (S5)", () => {
  it("classifies every football_krillion: and fk_ storage key in src/ as device or player", () => {
    const srcRoot = join(process.cwd(), "src");
    const files = walkSourceFiles(srcRoot);
    const unclassified: string[] = [];

    for (const file of files) {
      const rel = relative(srcRoot, file).replace(/\\/g, "/");
      const content = readFileSync(file, "utf-8");
      for (const match of content.matchAll(STORAGE_KEY_LITERAL_PATTERN)) {
        const key = match[2]!;
        const def = findStorageKeyDefinition(key);
        if (!def || (def.scope !== "device" && def.scope !== "player")) {
          unclassified.push(`${rel}: ${key}`);
        }
      }
    }

    expect(unclassified).toEqual([]);
  });

  it("has unique keys and valid scopes in STORAGE_KEYS", () => {
    const seen = new Set<string>();
    for (const def of STORAGE_KEYS) {
      expect(seen.has(def.key)).toBe(false);
      seen.add(def.key);
      expect(["device", "player"]).toContain(def.scope);
    }
  });
});
