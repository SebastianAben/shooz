import { existsSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assertSameOrigin } from "@/server/security/originCheck";

const MUTATING_METHODS = ["POST", "PUT", "PATCH", "DELETE"] as const;

function walkRouteFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      results.push(...walkRouteFiles(full));
    } else if (entry === "route.ts") {
      results.push(full);
    }
  }
  return results.sort();
}

describe("Origin check (R9)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("allows same-origin requests on localhost, LAN Wi-Fi IPs, reverse proxies, and BETTER_AUTH_URL", () => {
    vi.stubEnv("BETTER_AUTH_URL", "https://play.krillion.example");

    const allowedRequests = [
      // Localhost
      new NextRequest("http://localhost:3000/api/wallet/equip", {
        method: "POST",
        headers: { origin: "http://localhost:3000", host: "localhost:3000" },
      }),
      // Wi-Fi LAN address (no hardcoded localhost)
      new NextRequest("http://192.168.0.101:3000/api/wallet/equip", {
        method: "POST",
        headers: { origin: "http://192.168.0.101:3000", host: "192.168.0.101:3000" },
      }),
      // Behind Cloudflare Tunnel -> Nginx Proxy Manager
      new NextRequest("http://127.0.0.1:3000/api/wallet/equip", {
        method: "POST",
        headers: {
          origin: "https://game.myhomeserver.net",
          host: "127.0.0.1:3000",
          "x-forwarded-host": "game.myhomeserver.net",
          "x-forwarded-proto": "https",
        },
      }),
      // Matching BETTER_AUTH_URL even if internal host differs
      new NextRequest("http://127.0.0.1:3000/api/wallet/equip", {
        method: "POST",
        headers: {
          origin: "https://play.krillion.example",
          host: "127.0.0.1:3000",
        },
      }),
      // No Origin, safe Sec-Fetch-Site
      new NextRequest("http://localhost:3000/api/wallet/equip", {
        method: "POST",
        headers: { "sec-fetch-site": "same-origin" },
      }),
      new NextRequest("http://localhost:3000/api/wallet/equip", {
        method: "POST",
        headers: { "sec-fetch-site": "none" },
      }),
      // Neither Origin nor Sec-Fetch-Site (non-browser caller)
      new NextRequest("http://localhost:3000/api/wallet/equip", {
        method: "POST",
      }),
    ];

    for (const req of allowedRequests) {
      expect(() => assertSameOrigin(req)).not.toThrow();
    }
  });

  it("refuses foreign Origin, Origin: null, protocol downgrade, and cross-site Sec-Fetch-Site with 403 FOREIGN_ORIGIN", () => {
    vi.stubEnv("BETTER_AUTH_URL", "https://play.krillion.example");

    const blockedRequests = [
      new NextRequest("http://localhost:3000/api/wallet/equip", {
        method: "POST",
        headers: { origin: "https://evil.example", host: "localhost:3000" },
      }),
      new NextRequest("http://localhost:3000/api/wallet/equip", {
        method: "POST",
        headers: { origin: "http://localhost:3001", host: "localhost:3000" },
      }),
      new NextRequest("http://localhost:3000/api/wallet/equip", {
        method: "POST",
        headers: { origin: "null", host: "localhost:3000" },
      }),
      new NextRequest("http://localhost:3000/api/wallet/equip", {
        method: "POST",
        headers: { origin: "   ", host: "localhost:3000" },
      }),
      new NextRequest("http://127.0.0.1:3000/api/wallet/equip", {
        method: "POST",
        headers: {
          origin: "http://play.krillion.example",
          host: "127.0.0.1:3000",
        },
      }),
      new NextRequest("http://127.0.0.1:3000/api/wallet/equip", {
        method: "POST",
        headers: {
          origin: "https://play.krillion.example.evil.com",
          host: "127.0.0.1:3000",
        },
      }),
      new NextRequest("http://localhost:3000/api/wallet/equip", {
        method: "POST",
        headers: { "sec-fetch-site": "cross-site" },
      }),
      new NextRequest("http://localhost:3000/api/wallet/equip", {
        method: "POST",
        headers: { "sec-fetch-site": "same-site" },
      }),
    ];

    for (const req of blockedRequests) {
      expect(() => assertSameOrigin(req)).toThrowError(
        expect.objectContaining({ statusCode: 403, code: "FOREIGN_ORIGIN" })
      );
    }
  });

  it("verifies /api/wallet/import route is removed (R8)", () => {
    const importRoutePath = join(
      process.cwd(),
      "src",
      "app",
      "api",
      "wallet",
      "import",
      "route.ts"
    );
    expect(existsSync(importRoutePath)).toBe(false);
  });

  it("walks every API route file and verifies every mutating handler rejects foreign origins with 403 FOREIGN_ORIGIN", async () => {
    const apiRoot = join(process.cwd(), "src", "app", "api");
    const routeFiles = walkRouteFiles(apiRoot);
    expect(routeFiles.length).toBeGreaterThan(0);

    let checkedHandlers = 0;

    for (const file of routeFiles) {
      const rel = relative(apiRoot, file).replace(/\\/g, "/");
      const routePath = `/api/${rel.replace(/\/route\.ts$/, "")}`;
      const mod = (await import(pathToFileURL(file).href)) as Record<
        string,
        unknown
      >;

      for (const method of MUTATING_METHODS) {
        const handler = mod[method];
        if (typeof handler !== "function") continue;
        checkedHandlers += 1;

        const isCatchAll = routePath.includes("[...all]");
        const urlPath = isCatchAll
          ? "/api/auth/sign-in/social"
          : routePath.replace(/\[([^\]]+)\]/g, "test-id");
        const params = isCatchAll
          ? { all: ["sign-in", "social"] }
          : routePath.includes("[matchId]")
            ? { matchId: "test-match-id" }
            : {};

        const attackHeaderSets: readonly Record<string, string>[] = [
          { origin: "https://evil.example", host: "localhost:3000" },
          { origin: "null", host: "localhost:3000" },
          { "sec-fetch-site": "cross-site", host: "localhost:3000" },
        ];
        for (const headers of attackHeaderSets) {
          const req = new NextRequest(`http://localhost:3000${urlPath}`, {
            method,
            headers,
            body: "{}",
          });
          const res = (await (
            handler as (
              r: NextRequest,
              ctx: { params: Promise<Record<string, unknown>> }
            ) => Promise<Response>
          )(req, { params: Promise.resolve(params) })) as Response;

          expect(
            res.status,
            `${method} ${routePath} with ${JSON.stringify(headers)} must return 403`
          ).toBe(403);
          const json = (await res.json()) as { error?: { code?: string } };
          expect(
            json.error?.code,
            `${method} ${routePath} must return FOREIGN_ORIGIN`
          ).toBe("FOREIGN_ORIGIN");
        }
      }
    }

    expect(checkedHandlers).toBeGreaterThanOrEqual(12);
  });
});
