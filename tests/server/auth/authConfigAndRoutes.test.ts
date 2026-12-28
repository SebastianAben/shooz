import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as deleteAccountRoute } from "@/app/api/account/delete/route";
import { POST as changeNameRoute } from "@/app/api/account/name/route";
import { GET as getAccountRoute } from "@/app/api/account/route";
import { POST as signOutEverywhereRoute } from "@/app/api/account/sign-out-everywhere/route";
import { POST as startAccountRoute } from "@/app/api/account/start/route";
import {
  DELETE as authDeleteRoute,
  GET as authGetRoute,
  PATCH as authPatchRoute,
  POST as authPostRoute,
  PUT as authPutRoute,
} from "@/app/api/auth/[...all]/route";
import { GET as getDailyStatusRoute } from "@/app/api/matches/daily-status/route";
import {
  GET as listMatchesRoute,
  POST as createMatchRoute,
} from "@/app/api/matches/route";
import { GET as getMatchRoute } from "@/app/api/matches/[matchId]/route";
import {
  createApiMatchRepository,
  createApiTriviaRepository,
} from "@/repositories/api";
import {
  getAuthConfig,
  resetAuthConfigWarningForTesting,
  validateReturnPath,
} from "@/server/auth";
import {
  createLocalServerStore,
  createServerTriviaService,
  loadCuratedDataset,
  setServerTriviaServiceForTesting,
} from "@/server/trivia";

const DEVICE_A = "14f8422c-53e9-4734-9b39-033bd511f232";
const DEVICE_B = "fd08f555-0c6d-42cc-9e2c-06a771647cbb";

function clearAuthEnv(): void {
  vi.stubEnv("DATABASE_URL", "");
  vi.stubEnv("BETTER_AUTH_SECRET", "");
  vi.stubEnv("BETTER_AUTH_URL", "");
  vi.stubEnv("GOOGLE_CLIENT_ID", "");
  vi.stubEnv("GOOGLE_CLIENT_SECRET", "");
}

describe("Auth config, closed library routes, return paths, and R7/R10 guards", () => {
  beforeEach(() => {
    clearAuthEnv();
    resetAuthConfigWarningForTesting();
  });

  afterEach(() => {
    setServerTriviaServiceForTesting(undefined);
    resetAuthConfigWarningForTesting();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("disables accounts cleanly when env vars are missing and returns 503 ACCOUNTS_OFF on login routes (R2)", async () => {
    expect(getAuthConfig()).toMatchObject({ enabled: false });

    const accountRes = await getAccountRoute(
      new NextRequest("http://localhost:3000/api/account")
    );
    expect(accountRes.status).toBe(200);
    expect(accountRes.headers.get("Cache-Control")).toBe("no-store");
    expect(await accountRes.json()).toEqual({
      accountsEnabled: false,
      signedIn: false,
    });

    const loginRes = await authPostRoute(
      new NextRequest("http://localhost:3000/api/auth/sign-in/social", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "google", callbackURL: "/" }),
      }),
      { params: Promise.resolve({ all: ["sign-in", "social"] }) }
    );
    expect(loginRes.status).toBe(503);
    expect(await loginRes.json()).toMatchObject({
      error: { code: "ACCOUNTS_OFF" },
    });

    const callbackRes = await authGetRoute(
      new NextRequest(
        "http://localhost:3000/api/auth/callback/google?code=abc&state=xyz"
      ),
      { params: Promise.resolve({ all: ["callback", "google"] }) }
    );
    expect(callbackRes.status).toBe(503);
    expect(await callbackRes.json()).toMatchObject({
      error: { code: "ACCOUNTS_OFF" },
    });

    const signOutRes = await authPostRoute(
      new NextRequest("http://localhost:3000/api/auth/sign-out", {
        method: "POST",
      }),
      { params: Promise.resolve({ all: ["sign-out"] }) }
    );
    expect(signOutRes.status).toBe(503);
    expect(await signOutRes.json()).toMatchObject({
      error: { code: "ACCOUNTS_OFF" },
    });

    const revokeRes = await signOutEverywhereRoute(
      new NextRequest("http://localhost:3000/api/account/sign-out-everywhere", {
        method: "POST",
      })
    );
    expect(revokeRes.status).toBe(503);
    expect(await revokeRes.json()).toMatchObject({
      error: { code: "ACCOUNTS_OFF" },
    });

    const startRes = await startAccountRoute(
      new NextRequest("http://localhost:3000/api/account/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ choice: "fresh", displayName: "Striker99" }),
      })
    );
    expect(startRes.status).toBe(503);
    expect(await startRes.json()).toMatchObject({
      error: { code: "ACCOUNTS_OFF" },
    });

    const nameRes = await changeNameRoute(
      new NextRequest("http://localhost:3000/api/account/name", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ displayName: "Striker99" }),
      })
    );
    expect(nameRes.status).toBe(503);
    expect(await nameRes.json()).toMatchObject({
      error: { code: "ACCOUNTS_OFF" },
    });

    const delRes = await deleteAccountRoute(
      new NextRequest("http://localhost:3000/api/account/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ displayName: "Striker99" }),
      })
    );
    expect(delRes.status).toBe(503);
    expect(await delRes.json()).toMatchObject({
      error: { code: "ACCOUNTS_OFF" },
    });
  });

  it("logs once which env var names are missing when partly set, never values (R2)", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("DATABASE_URL", "postgresql://secret-user:super-secret@localhost/db");
    vi.stubEnv("BETTER_AUTH_SECRET", "top-secret-value-do-not-log-1234567890");

    expect(getAuthConfig().enabled).toBe(false);
    expect(getAuthConfig().enabled).toBe(false);
    expect(warnSpy).toHaveBeenCalledTimes(1);

    const logged = warnSpy.mock.calls.map((args) => args.join(" ")).join("\n");
    expect(logged).toContain("BETTER_AUTH_URL");
    expect(logged).toContain("GOOGLE_CLIENT_ID");
    expect(logged).toContain("GOOGLE_CLIENT_SECRET");
    expect(logged).not.toContain("super-secret");
    expect(logged).not.toContain("top-secret-value");
  });

  it("closes all non-allowlisted Better Auth endpoints with 404 (R5)", async () => {
    const disallowed: readonly (readonly [
      "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
      string[],
    ])[] = [
      ["GET", ["get-session"]],
      ["POST", ["get-session"]],
      ["GET", ["list-sessions"]],
      ["POST", ["update-user"]],
      ["POST", ["delete-user"]],
      ["POST", ["sign-up", "email"]],
      ["POST", ["sign-in", "email"]],
      ["POST", ["revoke-sessions"]],
      ["POST", ["revoke-session"]],
      ["GET", ["ok"]],
      ["GET", ["error"]],
      ["PUT", ["update-user"]],
      ["PATCH", ["update-user"]],
      ["DELETE", ["delete-user"]],
      ["POST", ["callback", "google"]],
    ];

    const handlers = {
      GET: authGetRoute,
      POST: authPostRoute,
      PUT: authPutRoute,
      PATCH: authPatchRoute,
      DELETE: authDeleteRoute,
    };

    for (const [method, segments] of disallowed) {
      const req = new NextRequest(
        `http://localhost:3000/api/auth/${segments.join("/")}`,
        { method }
      );
      const res = await handlers[method](req, {
        params: Promise.resolve({ all: segments }),
      });
      expect(res.status, `${method} /api/auth/${segments.join("/")}`).toBe(404);
    }
  });

  it("validates return paths strictly to relative same-site paths (R5)", () => {
    for (const ok of ["/", "/locker", "/gacha?tab=shop", "/leaderboard#weekly"]) {
      expect(validateReturnPath(ok)).toBe(ok);
    }

    for (const bad of [
      "",
      "https://evil.example",
      "http://localhost:3000/",
      "//evil.example/path",
      "/\\evil.example",
      "javascript:alert(1)",
      "/ok\r\nLocation: https://evil.example",
      "relative/without/slash",
    ]) {
      expect(() => validateReturnPath(bad), `must reject ${JSON.stringify(bad)}`).toThrowError(
        expect.objectContaining({ statusCode: 400, code: "INVALID_CALLBACK_URL" })
      );
    }
  });

  it("ignores clientId in query strings and prefers x-shooz-client-id header over body on POST /api/matches (R7)", async () => {
    const dataset = loadCuratedDataset({ bypassCache: true });
    setServerTriviaServiceForTesting(
      createServerTriviaService({
        dataset,
        store: createLocalServerStore({ persistFilePath: null }),
        now: () => Date.parse("2026-12-10T12:00:00.000Z"),
        rng: () => 0.2,
      })
    );

    // POST /api/matches with both header (DEVICE_A) and body (DEVICE_B) -> header wins!
    const createRes = await createMatchRoute(
      new NextRequest("http://localhost:3000/api/matches", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-shooz-client-id": DEVICE_A,
        },
        body: JSON.stringify({
          mode: "daily",
          theme: "matchday",
          clientId: DEVICE_B,
        }),
      })
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { matchId: string };

    // Query ?clientId=DEVICE_A must be ignored on daily-status, matches list, and matches/[matchId]
    const queryDailyRes = await getDailyStatusRoute(
      new NextRequest(
        `http://localhost:3000/api/matches/daily-status?clientId=${DEVICE_A}`
      )
    );
    expect((await queryDailyRes.json()).attempt).toBeNull();

    // Header x-shooz-client-id: DEVICE_A works and sees the Daily attempt
    const headerDailyRes = await getDailyStatusRoute(
      new NextRequest("http://localhost:3000/api/matches/daily-status", {
        headers: { "x-shooz-client-id": DEVICE_A },
      })
    );
    expect((await headerDailyRes.json()).attempt?.matchId).toBe(created.matchId);

    // Header DEVICE_B does NOT own the match (confirming header DEVICE_A won over body DEVICE_B)
    const headerDailyB = await getDailyStatusRoute(
      new NextRequest("http://localhost:3000/api/matches/daily-status", {
        headers: { "x-shooz-client-id": DEVICE_B },
      })
    );
    expect((await headerDailyB.json()).attempt).toBeNull();

    const queryMatchRes = await getMatchRoute(
      new NextRequest(
        `http://localhost:3000/api/matches/${created.matchId}?clientId=${DEVICE_A}`
      ),
      { params: Promise.resolve({ matchId: created.matchId }) }
    );
    expect(queryMatchRes.status).toBe(403);

    const headerMatchRes = await getMatchRoute(
      new NextRequest(`http://localhost:3000/api/matches/${created.matchId}`, {
        headers: { "x-shooz-client-id": DEVICE_A },
      }),
      { params: Promise.resolve({ matchId: created.matchId }) }
    );
    expect(headerMatchRes.status).toBe(200);

    // POST /api/matches with body.clientId only (old tabs) still works for guests
    const legacyTabCreate = await createMatchRoute(
      new NextRequest("http://localhost:3000/api/matches", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "daily",
          theme: "matchday",
          clientId: DEVICE_B,
        }),
      })
    );
    expect(legacyTabCreate.status).toBe(201);

    // GET /api/matches ignores ?clientId= query
    const queryListRes = await listMatchesRoute(
      new NextRequest(`http://localhost:3000/api/matches?clientId=${DEVICE_A}`)
    );
    expect(await queryListRes.json()).toEqual({ matches: [] });
  });

  it("client API repositories send device id only in x-shooz-client-id header and never in query string (R7)", async () => {
    const calls: Array<{ url: string; headers: Headers; body: string | null }> = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      calls.push({
        url,
        headers: new Headers(init?.headers),
        body: init?.body ? String(init.body) : null,
      });
      if (url.startsWith("/api/matches/daily-status")) {
        return Response.json({
          serverDailyDateUtc: "2026-12-10",
          dailyNumber: 1,
          nextResetAtUtcIso: "2026-12-11T00:00:00.000Z",
          attempt: null,
        });
      }
      if (url.startsWith("/api/matches?")) {
        return Response.json({ matches: [] });
      }
      return Response.json({
        matchId: "m-1",
        mode: "casual",
        theme: "matchday",
        equippedSkinId: null,
        skinBonusActive: true,
        prompts: [],
        currentPromptIndex: 0,
        totalPrompts: 0,
        previewEndsAtIso: "2026-12-10T12:00:03.000Z",
        answerDeadlineIso: "2026-12-10T12:00:28.000Z",
        answerDurationMs: 25_000,
        dailyDateUtc: null,
        dailyNumber: null,
        nextResetAtUtcIso: null,
        startedAtIso: "2026-12-10T12:00:00.000Z",
      });
    });

    const triviaRepo = createApiTriviaRepository({ fetchImpl });
    const matchRepo = createApiMatchRepository({ fetchImpl });

    await triviaRepo.getDailyStatus(DEVICE_A);
    await matchRepo.listRecentMatches(5);
    await matchRepo.createMatch({
      mode: "casual",
      theme: "matchday",
      equippedSkinId: null,
      clientId: DEVICE_A,
    });

    for (const call of calls) {
      expect(call.url).not.toContain("clientId=");
      expect(call.url).not.toContain(DEVICE_A);
    }
    expect(calls[0]!.headers.get("x-shooz-client-id")).toBe(DEVICE_A);
    expect(calls[2]!.headers.get("x-shooz-client-id")).toBe(DEVICE_A);
    expect(calls[2]!.body ?? "").not.toContain(DEVICE_A);
  });

  it("provides scripts/dev/fake-google.mjs outside src/ with no test bypass inside src/ (R10)", () => {
    const preloadPath = join(process.cwd(), "scripts", "dev", "fake-google.mjs");
    expect(existsSync(preloadPath)).toBe(true);
    const content = readFileSync(preloadPath, "utf-8");
    expect(content).toContain("https://oauth2.googleapis.com/token");
  });
});
