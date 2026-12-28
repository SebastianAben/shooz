import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { eq, sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { POST as deleteAccountRoute } from "@/app/api/account/delete/route";
import { POST as changeNameRoute } from "@/app/api/account/name/route";
import { GET as getAccountRoute } from "@/app/api/account/route";
import { POST as signOutEverywhereRoute } from "@/app/api/account/sign-out-everywhere/route";
import { POST as startAccountRoute } from "@/app/api/account/start/route";
import {
  GET as authGetRoute,
  POST as authPostRoute,
} from "@/app/api/auth/[...all]/route";
import { POST as gachaPullRoute } from "@/app/api/gacha/pull/route";
import { POST as gachaShopRoute } from "@/app/api/gacha/shop/route";
import { GET as getDailyStatusRoute } from "@/app/api/matches/daily-status/route";
import {
  GET as listMatchesRoute,
  POST as createMatchRoute,
} from "@/app/api/matches/route";
import { GET as getMatchRoute } from "@/app/api/matches/[matchId]/route";
import { POST as advanceMatchRoute } from "@/app/api/matches/[matchId]/advance/route";
import { POST as answerMatchRoute } from "@/app/api/matches/[matchId]/answer/route";
import { POST as completeMatchRoute } from "@/app/api/matches/[matchId]/complete/route";
import { POST as hintMatchRoute } from "@/app/api/matches/[matchId]/hint/route";
import { POST as resumeMatchRoute } from "@/app/api/matches/[matchId]/resume/route";
import { POST as createReportRoute } from "@/app/api/reports/route";
import { POST as devWalletRoute } from "@/app/api/wallet/dev/route";
import { POST as equipWalletRoute } from "@/app/api/wallet/equip/route";
import { GET as getWalletRoute } from "@/app/api/wallet/route";
import { DEVICE_ID_COOKIE } from "@/contracts/gacha";
import { MATCH_CONFIG } from "@/contracts/game";
import {
  authAccounts,
  authSessions,
  authUsers,
  closeDb,
  matches,
  players,
  wallets,
} from "@/db";
import { ALL_STAR_MIX } from "@/repositories/local/gachaBanners";
import {
  SESSION_MARKER_COOKIE,
  getAuthInstance,
  resetAuthForTesting,
} from "@/server/auth";
import { resolvePlayer } from "@/server/identity";
import {
  createPgTriviaStore,
  createServerTriviaService,
  loadCuratedDataset,
  setServerTriviaServiceForTesting,
} from "@/server/trivia";
import {
  createPgWalletStore,
  createWalletService,
  setServerWalletServiceForTesting,
} from "@/server/wallet";
import {
  acquireTestPgDatabase,
  type TestPgHandle,
} from "../../helpers/pgTestDb";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() ?? "";
const describePg = TEST_DATABASE_URL ? describe : describe.skip;

const ORIGIN = "http://localhost:3000";
const AUTH_SECRET = "test-only-better-auth-secret-32-chars-minimum-0001";
const GOOGLE_CLIENT_ID = "fake-google-client-id";
const GOOGLE_CLIENT_SECRET = "fake-google-client-secret";

interface FakeGoogleClaims {
  readonly iss: string;
  readonly aud: string;
  readonly sub: string;
  readonly email?: string;
  readonly email_verified?: boolean;
  readonly name?: string;
  readonly picture?: string;
  readonly iat: number;
  readonly exp: number;
}

function b64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function makeCookieJar() {
  const cookies = new Map<string, string>();
  return {
    capture(response: Response): Response {
      const setCookies =
        typeof response.headers.getSetCookie === "function"
          ? response.headers.getSetCookie()
          : [];
      for (const raw of setCookies) {
        const [pair] = raw.split(";");
        if (!pair) continue;
        const eqIdx = pair.indexOf("=");
        if (eqIdx <= 0) continue;
        const name = pair.slice(0, eqIdx).trim();
        const value = pair.slice(eqIdx + 1).trim();
        if (/max-age=0/i.test(raw) || value === "") {
          cookies.delete(name);
        } else {
          cookies.set(name, value);
        }
      }
      return response;
    },
    header(): string {
      return [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
    },
    get(name: string): string | undefined {
      return cookies.get(name);
    },
    set(name: string, value: string): void {
      cookies.set(name, value);
    },
    delete(name: string): void {
      cookies.delete(name);
    },
    keys(): string[] {
      return [...cookies.keys()];
    },
  };
}

type CookieJar = ReturnType<typeof makeCookieJar>;

async function getUnusedLocalPort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => reject(new Error("Could not allocate port")));
        return;
      }
      const { port } = addr;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

describePg("PB10 step 4: PostgreSQL accounts, privacy, identity, and attack tests", () => {
  let pgHandle: TestPgHandle;
  let realFetch: typeof fetch;
  let activeGoogleClaims: FakeGoogleClaims;
  let clockMs = Date.parse("2026-12-10T12:00:00.000Z");

  function stubAuthEnv(dbUrl = TEST_DATABASE_URL): void {
    vi.stubEnv("DATABASE_URL", dbUrl);
    vi.stubEnv("BETTER_AUTH_SECRET", AUTH_SECRET);
    vi.stubEnv("BETTER_AUTH_URL", ORIGIN);
    vi.stubEnv("GOOGLE_CLIENT_ID", GOOGLE_CLIENT_ID);
    vi.stubEnv("GOOGLE_CLIENT_SECRET", GOOGLE_CLIENT_SECRET);
  }

  function installFakeGoogleFetch(): void {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.startsWith("https://oauth2.googleapis.com/token")) {
        return Response.json({
          access_token: "ACCESS-SECRET-TOKEN",
          refresh_token: "REFRESH-SECRET-TOKEN",
          expires_in: 3599,
          scope: "openid email profile",
          token_type: "Bearer",
          id_token: `${b64url({ alg: "RS256", kid: "test-key" })}.${b64url(
            activeGoogleClaims
          )}.c2lnbmF0dXJl`,
        });
      }
      throw new Error(`Blocked unexpected network call in test: ${url} (${init?.method ?? "GET"})`);
    }) as typeof fetch;
  }

  async function signInWithGoogle(
    jar: CookieJar,
    claims: FakeGoogleClaims,
    bodyExtra: Record<string, unknown> = {}
  ): Promise<{
    readonly authorizeUrl: URL;
    readonly callbackResponse: Response;
  }> {
    activeGoogleClaims = claims;
    const startReq = new NextRequest(`${ORIGIN}/api/auth/sign-in/social`, {
      method: "POST",
      headers: {
        origin: ORIGIN,
        host: "localhost:3000",
        "content-type": "application/json",
        cookie: jar.header(),
        "user-agent": "SensitiveBrowser/9.9",
        "x-forwarded-for": "203.0.113.9",
      },
      body: JSON.stringify({
        provider: "google",
        callbackURL: "/",
        ...bodyExtra,
      }),
    });
    const startRes = jar.capture(
      await authPostRoute(startReq, {
        params: Promise.resolve({ all: ["sign-in", "social"] }),
      })
    );
    expect(startRes.status).toBe(200);
    const startJson = (await startRes.json()) as { url: string };
    const authorizeUrl = new URL(startJson.url);
    const state = authorizeUrl.searchParams.get("state")!;
    expect(state).toBeTruthy();

    const cbReq = new NextRequest(
      `${ORIGIN}/api/auth/callback/google?code=fake-code&state=${encodeURIComponent(state)}`,
      {
        method: "GET",
        headers: {
          host: "localhost:3000",
          cookie: jar.header(),
          "user-agent": "SensitiveBrowser/9.9",
          "x-forwarded-for": "203.0.113.9",
        },
      }
    );
    const callbackResponse = jar.capture(
      await authGetRoute(cbReq, {
        params: Promise.resolve({ all: ["callback", "google"] }),
      })
    );
    return { authorizeUrl, callbackResponse };
  }

  async function completeFreshSetup(
    jar: CookieJar,
    displayName: string
  ): Promise<Response> {
    const res = jar.capture(
      await startAccountRoute(
        new NextRequest(`${ORIGIN}/api/account/start`, {
          method: "POST",
          headers: {
            origin: ORIGIN,
            host: "localhost:3000",
            cookie: jar.header(),
            "content-type": "application/json",
          },
          body: JSON.stringify({ choice: "fresh", displayName }),
        })
      )
    );
    expect(res.status).toBe(200);
    return res;
  }

  async function dumpAuthTables() {
    const [u, a, s, v] = await Promise.all([
      pgHandle.db.execute(sql`SELECT * FROM "user"`),
      pgHandle.db.execute(sql`SELECT * FROM "account"`),
      pgHandle.db.execute(sql`SELECT * FROM "session"`),
      pgHandle.db.execute(sql`SELECT * FROM "verification"`),
    ]);
    return {
      user: u.rows,
      account: a.rows,
      session: s.rows,
      verification: v.rows,
    };
  }

  beforeAll(async () => {
    realFetch = globalThis.fetch;
    pgHandle = await acquireTestPgDatabase(TEST_DATABASE_URL);
  });

  beforeEach(async () => {
    clockMs = Date.parse("2026-12-10T12:00:00.000Z");
    await pgHandle.truncateAll();
    resetAuthForTesting();
    await closeDb();
    stubAuthEnv();
    installFakeGoogleFetch();

    const walletStore = createPgWalletStore({ db: pgHandle.db });
    const walletService = createWalletService({
      store: walletStore,
      randomInt: () => 0,
    });
    const triviaStore = createPgTriviaStore({ db: pgHandle.db });
    const triviaService = createServerTriviaService({
      dataset: loadCuratedDataset({ bypassCache: true }),
      store: triviaStore,
      wallet: walletService,
      now: () => clockMs,
      rng: () => 0.2,
    });
    setServerWalletServiceForTesting(walletService);
    setServerTriviaServiceForTesting(triviaService);
  });

  afterEach(async () => {
    globalThis.fetch = realFetch;
    setServerWalletServiceForTesting(undefined);
    setServerTriviaServiceForTesting(undefined);
    resetAuthForTesting();
    await closeDb();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    globalThis.fetch = realFetch;
    await pgHandle.close();
  });

  it("strips name, photo, OAuth tokens, IP, and User-Agent after 1st and 2nd login, uses openid email scope, and sets 30-day session (R1, R4)", async () => {
    const claims: FakeGoogleClaims = {
      iss: "https://accounts.google.com",
      aud: GOOGLE_CLIENT_ID,
      sub: "google-sub-1098",
      email: "player1@example.test",
      email_verified: true,
      name: "Secret Real Name",
      picture: "https://photos.example.test/avatar-secret.png",
      iat: 1,
      exp: 9_999_999_999,
    };

    const jar1 = makeCookieJar();
    const first = await signInWithGoogle(jar1, claims);
    expect(first.authorizeUrl.searchParams.get("scope")).toBe("openid email");
    expect(first.authorizeUrl.searchParams.get("include_granted_scopes")).not.toBe("true");
    expect(first.callbackResponse.status).toBe(302);
    expect(first.callbackResponse.headers.get("location")).toBe("/");
    expect(jar1.get(SESSION_MARKER_COOKIE)).toBe("1");

    const privateDataRegex =
      /Secret Real Name|avatar-secret\.png|ACCESS-SECRET-TOKEN|REFRESH-SECRET-TOKEN|c2lnbmF0dXJl|SensitiveBrowser|203\.0\.113\.9/;

    const dump1 = await dumpAuthTables();
    expect(dump1.user).toHaveLength(1);
    expect(dump1.account).toHaveLength(1);
    expect(dump1.session).toHaveLength(1);
    expect(JSON.stringify(dump1)).not.toMatch(privateDataRegex);

    const sessionRow1 = dump1.session[0] as { expires_at: Date | string };
    const daysRemaining = Math.round(
      (new Date(sessionRow1.expires_at).getTime() - Date.now()) / 86_400_000
    );
    expect(daysRemaining).toBeGreaterThanOrEqual(29);
    expect(daysRemaining).toBeLessThanOrEqual(31);

    // Second login from another browser -> still zero private fields stored
    const jar2 = makeCookieJar();
    const second = await signInWithGoogle(jar2, claims);
    expect(second.callbackResponse.status).toBe(302);

    const dump2 = await dumpAuthTables();
    expect(dump2.user).toHaveLength(1);
    expect(dump2.account).toHaveLength(1);
    expect(dump2.session).toHaveLength(2);
    expect(JSON.stringify(dump2)).not.toMatch(privateDataRegex);

    await completeFreshSetup(jar1, "SlidingUser1");

    // Session sliding renewal while in use: age session > 1 day, then call /api/wallet -> renewed to ~30 days
    const agedExpires = new Date(Date.now() + 20 * 86_400_000);
    await pgHandle.db
      .update(authSessions)
      .set({ expiresAt: agedExpires });
    const renewRes = await getWalletRoute(
      new NextRequest(`${ORIGIN}/api/wallet`, {
        headers: { cookie: jar1.header() },
      })
    );
    expect(renewRes.status).toBe(200);
    const renewedCookies = renewRes.headers.getSetCookie();
    expect(renewedCookies.some((c) => c.includes("better-auth.session_token="))).toBe(true);
    const refreshedRows = await pgHandle.db.select().from(authSessions);
    expect(
      refreshedRows.some(
        (row) => row.expiresAt.getTime() > agedExpires.getTime() + 5 * 86_400_000
      )
    ).toBe(true);

    // Login without email claim is refused cleanly without creating a user
    const noEmailJar = makeCookieJar();
    const noEmail = await signInWithGoogle(noEmailJar, {
      iss: "https://accounts.google.com",
      aud: GOOGLE_CLIENT_ID,
      sub: "google-sub-no-email",
      iat: 1,
      exp: 9_999_999_999,
    });
    expect(noEmail.callbackResponse.status).toBe(302);
    expect(noEmail.callbackResponse.headers.get("location")).toContain("error=");
    expect((await pgHandle.db.select().from(authUsers))).toHaveLength(1);
  });

  it("blocks implicit linking when a second Google sub uses the same verified email without throwing 500 (R4)", async () => {
    const jar1 = makeCookieJar();
    const first = await signInWithGoogle(jar1, {
      iss: "https://accounts.google.com",
      aud: GOOGLE_CLIENT_ID,
      sub: "google-sub-first",
      email: "shared@example.test",
      email_verified: true,
      iat: 1,
      exp: 9_999_999_999,
    });
    expect(first.callbackResponse.status).toBe(302);
    expect(first.callbackResponse.headers.get("location")).toBe("/");

    // Second Google sub with the SAME verified email
    const jar2 = makeCookieJar();
    const second = await signInWithGoogle(jar2, {
      iss: "https://accounts.google.com",
      aud: GOOGLE_CLIENT_ID,
      sub: "google-sub-second-attacker",
      email: "shared@example.test",
      email_verified: true,
      iat: 1,
      exp: 9_999_999_999,
    });

    // Must be a clear refusal redirect, NOT a 500 and NOT signed in
    expect(second.callbackResponse.status).toBe(302);
    expect(second.callbackResponse.headers.get("location")).toContain(
      "error=account_not_linked"
    );
    expect(jar2.get(SESSION_MARKER_COOKIE)).toBeUndefined();

    // Verify DB: still only 1 user, 1 account (google-sub-first), 1 session
    const dump = await dumpAuthTables();
    expect(dump.user).toHaveLength(1);
    expect(dump.account).toHaveLength(1);
    expect((dump.account[0] as { account_id: string }).account_id).toBe(
      "google-sub-first"
    );
    expect(dump.session).toHaveLength(1);
  });

  it("closes Better Auth endpoints even when signed in, exposes minimal /api/account, supports sign-out-everywhere, and rejects open redirects / scope overrides (R5)", async () => {
    const jar1 = makeCookieJar();
    const jar2 = makeCookieJar();
    const claims: FakeGoogleClaims = {
      iss: "https://accounts.google.com",
      aud: GOOGLE_CLIENT_ID,
      sub: "google-sub-r5",
      email: "r5@example.test",
      email_verified: true,
      iat: 1,
      exp: 9_999_999_999,
    };
    await signInWithGoogle(jar1, claims);
    await signInWithGoogle(jar2, claims);

    // Closed library endpoints return 404 even with a valid session
    const getSessionRes = await authGetRoute(
      new NextRequest(`${ORIGIN}/api/auth/get-session`, {
        headers: { cookie: jar1.header() },
      }),
      { params: Promise.resolve({ all: ["get-session"] }) }
    );
    expect(getSessionRes.status).toBe(404);

    // Open redirect attempt on sign-in/social -> 400 INVALID_CALLBACK_URL
    const badRedirectRes = await authPostRoute(
      new NextRequest(`${ORIGIN}/api/auth/sign-in/social`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          host: "localhost:3000",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          provider: "google",
          callbackURL: "https://evil.example/steal",
        }),
      }),
      { params: Promise.resolve({ all: ["sign-in", "social"] }) }
    );
    expect(badRedirectRes.status).toBe(400);
    expect(await badRedirectRes.json()).toMatchObject({
      error: { code: "INVALID_CALLBACK_URL" },
    });

    // Scope override attempt -> ignored/stripped so Google only gets openid email
    const scopeRes = await authPostRoute(
      new NextRequest(`${ORIGIN}/api/auth/sign-in/social`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          host: "localhost:3000",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          provider: "google",
          callbackURL: "/locker",
          scopes: ["openid", "email", "profile"],
        }),
      }),
      { params: Promise.resolve({ all: ["sign-in", "social"] }) }
    );
    expect(scopeRes.status).toBe(200);
    const scopeUrl = new URL(((await scopeRes.json()) as { url: string }).url);
    expect(scopeUrl.searchParams.get("scope")).toBe("openid email");

    // GET /api/account returns setup status with suggested name and guest preview (zero IDs, tokens, or email)
    const acctRes = await getAccountRoute(
      new NextRequest(`${ORIGIN}/api/account`, {
        headers: { cookie: jar1.header() },
      })
    );
    expect(acctRes.status).toBe(200);
    const acctBody = (await acctRes.json()) as Record<string, unknown>;
    expect(Object.keys(acctBody).sort()).toEqual([
      "accountsEnabled",
      "guest",
      "setupNeeded",
      "signedIn",
      "suggestedDisplayName",
    ]);
    expect(acctBody).toMatchObject({
      accountsEnabled: true,
      signedIn: true,
      setupNeeded: true,
      guest: null,
    });
    expect(typeof acctBody.suggestedDisplayName).toBe("string");

    // POST /api/account/sign-out-everywhere revokes BOTH browser 1 and browser 2 immediately
    const revokeRes = jar1.capture(
      await signOutEverywhereRoute(
        new NextRequest(`${ORIGIN}/api/account/sign-out-everywhere`, {
          method: "POST",
          headers: {
            origin: ORIGIN,
            host: "localhost:3000",
            cookie: jar1.header(),
          },
        })
      )
    );
    expect(revokeRes.status).toBe(200);
    expect(jar1.get(SESSION_MARKER_COOKIE)).toBeUndefined();

    // Browser 2 (still holding old session cookie + marker) immediately gets 401 SIGN_IN_AGAIN
    const b2Wallet = await getWalletRoute(
      new NextRequest(`${ORIGIN}/api/wallet`, {
        headers: {
          cookie: jar2.header(),
          "x-shooz-client-id": randomUUID(),
        },
      })
    );
    expect(b2Wallet.status).toBe(401);
    expect(await b2Wallet.json()).toMatchObject({
      error: { code: "SIGN_IN_AGAIN" },
    });
  });

  it("handles concurrent first-use player creation, never leaks playerId in cookies/responses, and cascades user deletion (R3, R6)", async () => {
    const jar = makeCookieJar();
    await signInWithGoogle(jar, {
      iss: "https://accounts.google.com",
      aud: GOOGLE_CLIENT_ID,
      sub: "google-sub-r6-concurrent",
      email: "concurrent@example.test",
      email_verified: true,
      iat: 1,
      exp: 9_999_999_999,
    });

    const decoyDevice = randomUUID();
    // 5 concurrent start requests for brand-new account -> exactly 1 player row created
    const startResults = await Promise.all(
      Array.from({ length: 5 }, () =>
        startAccountRoute(
          new NextRequest(`${ORIGIN}/api/account/start`, {
            method: "POST",
            headers: {
              origin: ORIGIN,
              host: "localhost:3000",
              cookie: jar.header(),
              "x-shooz-client-id": decoyDevice,
              "content-type": "application/json",
            },
            body: JSON.stringify({ choice: "fresh", displayName: "Concurrent1" }),
          })
        )
      )
    );
    for (const res of startResults) {
      expect(res.status).toBe(200);
    }

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        getWalletRoute(
          new NextRequest(`${ORIGIN}/api/wallet`, {
            headers: {
              cookie: jar.header(),
              "x-shooz-client-id": decoyDevice,
            },
          })
        )
      )
    );

    const playerRows = await pgHandle.db.select().from(players);
    expect(playerRows).toHaveLength(1);
    const accountPlayerId = playerRows[0]!.id;
    const accountUserId = playerRows[0]!.userId!;
    expect(accountPlayerId).not.toBe(decoyDevice);

    for (const res of results) {
      expect(res.status).toBe(200);
      const setCookie = res.headers.get("set-cookie") ?? "";
      expect(setCookie).not.toContain(DEVICE_ID_COOKIE);
      expect(setCookie).not.toContain(accountPlayerId);
      const text = await res.text();
      expect(text).not.toContain(accountPlayerId);
      expect(text).not.toContain(accountUserId);
      expect(text).not.toContain("concurrent@example.test");
    }

    // Create a wallet mutation + match for the account, then delete the user -> CASCADE removes everything
    const addRes = await devWalletRoute(
      new NextRequest(`${ORIGIN}/api/wallet/dev`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          host: "localhost:3000",
          cookie: jar.header(),
          "content-type": "application/json",
        },
        body: JSON.stringify({ action: "add_coins" }),
      })
    );
    expect(addRes.status).toBe(200);

    const matchRes = await createMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          host: "localhost:3000",
          cookie: jar.header(),
          "content-type": "application/json",
        },
        body: JSON.stringify({ mode: "casual", theme: "matchday" }),
      })
    );
    expect(matchRes.status).toBe(201);

    await pgHandle.db.delete(authUsers).where(eq(authUsers.id, accountUserId));

    expect(await pgHandle.db.select().from(authSessions)).toHaveLength(0);
    expect(await pgHandle.db.select().from(authAccounts)).toHaveLength(0);
    expect(await pgHandle.db.select().from(players)).toHaveLength(0);
    expect(await pgHandle.db.select().from(wallets)).toHaveLength(0);
    expect(await pgHandle.db.select().from(matches)).toHaveLength(0);
  });

  it("blocks moved guest device ids with 409 GUEST_MOVED even under a concurrent move race (R6)", async () => {
    const guestId = randomUUID();
    // Guest earns coins and starts a match
    const devRes = await devWalletRoute(
      new NextRequest(`${ORIGIN}/api/wallet/dev`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          host: "localhost:3000",
          "x-shooz-client-id": guestId,
          "content-type": "application/json",
        },
        body: JSON.stringify({ action: "add_coins" }),
      })
    );
    expect(devRes.status).toBe(200);

    const matchRes = await createMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          host: "localhost:3000",
          "x-shooz-client-id": guestId,
          "content-type": "application/json",
        },
        body: JSON.stringify({ mode: "casual", theme: "matchday" }),
      })
    );
    expect(matchRes.status).toBe(201);
    const { matchId } = (await matchRes.json()) as { matchId: string };

    // Create a user in DB (via login) and simulate step 5 moving the guest by setting players.user_id
    const jar = makeCookieJar();
    await signInWithGoogle(jar, {
      iss: "https://accounts.google.com",
      aud: GOOGLE_CLIENT_ID,
      sub: "google-sub-moved-guest",
      email: "moved@example.test",
      email_verified: true,
      iat: 1,
      exp: 9_999_999_999,
    });
    const [userRow] = await pgHandle.db.select().from(authUsers).limit(1);

    // Simulate race: start a transaction that holds FOR UPDATE on `players`, moves the guest, then commits
    // while a guest wallet write AND a guest match write are already past resolvePlayer()!
    const { computePlayerTag, runWithResolvedPlayer } = await import("@/server/identity");
    const walletStore = createPgWalletStore({ db: pgHandle.db });
    const triviaStore = createPgTriviaStore({ db: pgHandle.db });

    let releaseMove!: () => void;
    const moveLockHeld = new Promise<void>((resolve) => {
      void pgHandle.db.transaction(async (tx) => {
        await tx.execute(
          sql`SELECT id FROM players WHERE id = ${guestId} FOR UPDATE`
        );
        resolve();
        await new Promise<void>((r) => {
          releaseMove = r;
        });
        await tx
          .update(players)
          .set({ userId: userRow!.id })
          .where(eq(players.id, guestId));
      });
    });

    await moveLockHeld;

    // Launch both guest writes while move tx holds row lock (simulating race AFTER resolvePlayer passed)
    const guestIdentity = {
      kind: "guest" as const,
      playerId: guestId,
      playerTag: computePlayerTag(guestId),
      setCookies: [] as const,
    };

    const walletRefused = expect(runWithResolvedPlayer(guestIdentity, () =>
      walletStore.updateWallet(guestId, (current) => ({
        wallet: { ...current!, shoozCoins: current!.shoozCoins + 500 },
        value: true,
      }))
    )).rejects.toMatchObject({ statusCode: 409, code: "GUEST_MOVED" });

    const matchRefused = expect(runWithResolvedPlayer(guestIdentity, () =>
      triviaStore.withMatch(matchId, async (txStore) => {
        const m = await txStore.getMatch(matchId);
        await txStore.saveMatch({ ...m!, baseScore: 999 });
      })
    )).rejects.toMatchObject({ statusCode: 409, code: "GUEST_MOVED" });

    // Release the move only once both writes are really waiting for its lock.
    try {
      await vi.waitFor(async () => {
        const waiting = await pgHandle.db.execute(
          sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event IN ('transactionid', 'tuple')`
        );
        expect(waiting.rows[0]?.n).toBe(2);
      }, { timeout: 2_000 });
    } finally {
      releaseMove();
    }

    await walletRefused;
    await matchRefused;

    // Verify account's wallet and match were NOT touched by the racing guest writes
    const [walletAfter] = await pgHandle.db
      .select()
      .from(wallets)
      .where(eq(wallets.playerId, guestId));
    expect(walletAfter?.shoozCoins).toBe(1300);

    const [matchAfter] = await pgHandle.db
      .select()
      .from(matches)
      .where(eq(matches.id, matchId));
    expect(matchAfter?.baseScore).toBe(0);

    // And subsequent HTTP calls with the moved guest device id return 409 GUEST_MOVED
    const movedWalletRes = await getWalletRoute(
      new NextRequest(`${ORIGIN}/api/wallet`, {
        headers: { "x-shooz-client-id": guestId },
      })
    );
    expect(movedWalletRes.status).toBe(409);
    expect(await movedWalletRes.json()).toMatchObject({
      error: { code: "GUEST_MOVED" },
    });

    const movedMatchRes = await getMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches/${matchId}`, {
        headers: { "x-shooz-client-id": guestId },
      }),
      { params: Promise.resolve({ matchId }) }
    );
    expect(movedMatchRes.status).toBe(409);
    expect(await movedMatchRes.json()).toMatchObject({
      error: { code: "GUEST_MOVED" },
    });
  });

  it("returns 401 SIGN_IN_AGAIN for expired/revoked sessions or orphan marker cookie, allows sign-out with invalid session, and returns 503 when DB is down (R6)", async () => {
    const jar = makeCookieJar();
    await signInWithGoogle(jar, {
      iss: "https://accounts.google.com",
      aud: GOOGLE_CLIENT_ID,
      sub: "google-sub-expiry",
      email: "expiry@example.test",
      email_verified: true,
      iat: 1,
      exp: 9_999_999_999,
    });

    const guestId = randomUUID();

    // 1. Marker cookie WITHOUT session token cookie (browser deleted expired cookie) -> 401 SIGN_IN_AGAIN
    const markerOnlyJar = makeCookieJar();
    markerOnlyJar.set(SESSION_MARKER_COOKIE, "1");
    const markerRes = await getWalletRoute(
      new NextRequest(`${ORIGIN}/api/wallet`, {
        headers: {
          cookie: markerOnlyJar.header(),
          "x-shooz-client-id": guestId,
        },
      })
    );
    expect(markerRes.status).toBe(401);
    expect(await markerRes.json()).toMatchObject({
      error: { code: "SIGN_IN_AGAIN" },
    });

    // 2. Expired session in DB -> 401 SIGN_IN_AGAIN (never silently guest)
    await pgHandle.db
      .update(authSessions)
      .set({ expiresAt: new Date(Date.now() - 60_000) });

    const expiredRes = await getWalletRoute(
      new NextRequest(`${ORIGIN}/api/wallet`, {
        headers: {
          cookie: jar.header(),
          "x-shooz-client-id": guestId,
        },
      })
    );
    expect(expiredRes.status).toBe(401);
    expect(await expiredRes.json()).toMatchObject({
      error: { code: "SIGN_IN_AGAIN" },
    });

    // 3. Sign-out works EVEN with an invalid/expired session and clears marker + session cookies
    const signOutRes = jar.capture(
      await authPostRoute(
        new NextRequest(`${ORIGIN}/api/auth/sign-out`, {
          method: "POST",
          headers: {
            origin: ORIGIN,
            host: "localhost:3000",
            cookie: jar.header(),
            // Announced as JSON but empty: the library alone answers 400 here.
            "content-type": "application/json",
          },
        }),
        { params: Promise.resolve({ all: ["sign-out"] }) }
      )
    );
    expect(signOutRes.status).toBe(200);
    expect(jar.get(SESSION_MARKER_COOKIE)).toBeUndefined();
    expect(jar.header()).not.toContain("session_token");

    // After sign-out, player is back to guest play cleanly
    const guestWalletRes = await getWalletRoute(
      new NextRequest(`${ORIGIN}/api/wallet`, {
        headers: {
          cookie: jar.header(),
          "x-shooz-client-id": guestId,
        },
      })
    );
    expect(guestWalletRes.status).toBe(200);

    // 4. Session looked up at most once per Request object
    const jarFresh = makeCookieJar();
    await signInWithGoogle(jarFresh, {
      iss: "https://accounts.google.com",
      aud: GOOGLE_CLIENT_ID,
      sub: "google-sub-once",
      email: "once@example.test",
      email_verified: true,
      iat: 1,
      exp: 9_999_999_999,
    });
    await completeFreshSetup(jarFresh, "OnceLookup1");
    const auth = getAuthInstance();
    expect(auth).not.toBeNull();
    const getSessionSpy = vi.spyOn(auth!.api, "getSession");
    const singleRequest = new NextRequest(`${ORIGIN}/api/wallet`, {
      headers: { cookie: jarFresh.header() },
    });
    const r1 = await resolvePlayer(singleRequest, { requirePlayer: true });
    const r2 = await resolvePlayer(singleRequest, { requirePlayer: true });
    expect(r1.kind).toBe("account");
    expect(r2.playerId).toBe(r1.playerId);
    expect(getSessionSpy).toHaveBeenCalledTimes(1);

    // 5. Database unreachable while signed in -> 503 (never 401 and never guest), and never logs session token or email
    const [freshSessionRow] = await pgHandle.db
      .select({ token: authSessions.token })
      .from(authSessions)
      .limit(1);
    const rawSessionToken = freshSessionRow!.token;
    const errorLogSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const deadPort = await getUnusedLocalPort();
    resetAuthForTesting();
    await closeDb();
    stubAuthEnv(`postgresql://127.0.0.1:${deadPort}/shooz_test`);
    setServerWalletServiceForTesting(undefined);
    setServerTriviaServiceForTesting(undefined);

    const dbDownRes = await getWalletRoute(
      new NextRequest(`${ORIGIN}/api/wallet`, {
        headers: {
          cookie: jarFresh.header(),
          "x-shooz-client-id": guestId,
        },
      })
    );
    expect(dbDownRes.status).toBe(503);

    const loginDownRes = await authPostRoute(
      new NextRequest(`${ORIGIN}/api/auth/sign-in/social`, {
        method: "POST",
        headers: { origin: ORIGIN, host: "localhost:3000", "content-type": "application/json" },
        body: JSON.stringify({ provider: "google" }),
      }),
      { params: Promise.resolve({ all: ["sign-in", "social"] }) }
    );
    expect(loginDownRes.status).toBe(503);
    expect(await loginDownRes.json()).toMatchObject({
      error: { code: "SIGN_IN_UNAVAILABLE" },
    });
    const loggedErrors = errorLogSpy.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(loggedErrors).not.toContain(rawSessionToken);
    expect(loggedErrors).not.toContain("once@example.test");
  });

  it("blocks cross-player reads and writes in a 4-player attack matrix (2 accounts + 2 guests)", async () => {
    const dataset = loadCuratedDataset({ bypassCache: true });

    // Set up Account A, Account B, Guest 1, Guest 2
    const jarA = makeCookieJar();
    const jarB = makeCookieJar();
    await signInWithGoogle(jarA, {
      iss: "https://accounts.google.com",
      aud: GOOGLE_CLIENT_ID,
      sub: "attack-sub-a",
      email: "attacker-a@example.test",
      email_verified: true,
      iat: 1,
      exp: 9_999_999_999,
    });
    await signInWithGoogle(jarB, {
      iss: "https://accounts.google.com",
      aud: GOOGLE_CLIENT_ID,
      sub: "attack-sub-b",
      email: "attacker-b@example.test",
      email_verified: true,
      iat: 1,
      exp: 9_999_999_999,
    });
    await completeFreshSetup(jarA, "AttackerA_1");
    await completeFreshSetup(jarB, "AttackerB_2");
    const guest1 = randomUUID();
    const guest2 = randomUUID();

    interface Actor {
      readonly name: string;
      readonly headers: (spoofDevice?: string) => Record<string, string>;
      playerId?: string;
      matchId?: string;
      firstPromptId?: string;
      expectedCoins?: number;
    }

    const actors: Actor[] = [
      {
        name: "AccountA",
        headers: (spoof) => ({
          origin: ORIGIN,
          host: "localhost:3000",
          cookie: jarA.header(),
          ...(spoof ? { "x-shooz-client-id": spoof } : {}),
        }),
      },
      {
        name: "AccountB",
        headers: (spoof) => ({
          origin: ORIGIN,
          host: "localhost:3000",
          cookie: jarB.header(),
          ...(spoof ? { "x-shooz-client-id": spoof } : {}),
        }),
      },
      {
        name: "Guest1",
        headers: (spoof) => ({
          origin: ORIGIN,
          host: "localhost:3000",
          "x-shooz-client-id": spoof ?? guest1,
        }),
      },
      {
        name: "Guest2",
        headers: (spoof) => ({
          origin: ORIGIN,
          host: "localhost:3000",
          "x-shooz-client-id": spoof ?? guest2,
        }),
      },
    ];

    // Give each actor distinct wallet coins and a Casual match
    for (let i = 0; i < actors.length; i += 1) {
      const actor = actors[i]!;
      for (let k = 0; k <= i; k += 1) {
        const res = await devWalletRoute(
          new NextRequest(`${ORIGIN}/api/wallet/dev`, {
            method: "POST",
            headers: {
              ...actor.headers(),
              "content-type": "application/json",
            },
            body: JSON.stringify({ action: "add_coins" }),
          })
        );
        expect(res.status).toBe(200);
      }
      const wRes = await getWalletRoute(
        new NextRequest(`${ORIGIN}/api/wallet`, { headers: actor.headers() })
      );
      expect(wRes.status).toBe(200);
      actor.expectedCoins = ((await wRes.json()) as { wallet: { shoozCoins: number } }).wallet.shoozCoins;
      expect(actor.expectedCoins).toBe(300 + (i + 1) * 1000);

      const mRes = await createMatchRoute(
        new NextRequest(`${ORIGIN}/api/matches`, {
          method: "POST",
          headers: {
            ...actor.headers(),
            "content-type": "application/json",
          },
          body: JSON.stringify({ mode: "daily", theme: "matchday" }),
        })
      );
      expect(mRes.status).toBe(201);
      const mJson = (await mRes.json()) as {
        matchId: string;
        prompts: { id: string }[];
      };
      actor.matchId = mJson.matchId;
      actor.firstPromptId = mJson.prompts[0]!.id;
    }

    const dbPlayers = await pgHandle.db.select().from(players);
    expect(dbPlayers).toHaveLength(4);
    const accountAPlayerId = dbPlayers.find(
      (p) => p.id !== guest1 && p.id !== guest2 && p.userId !== null
    )!.id;
    // Map exact playerIds for all 4 actors
    const resA = await resolvePlayer(
      new NextRequest(`${ORIGIN}/api/wallet`, { headers: actors[0]!.headers() }),
      { requirePlayer: true }
    );
    const resB = await resolvePlayer(
      new NextRequest(`${ORIGIN}/api/wallet`, { headers: actors[1]!.headers() }),
      { requirePlayer: true }
    );
    actors[0]!.playerId = resA.playerId;
    actors[1]!.playerId = resB.playerId;
    actors[2]!.playerId = guest1;
    actors[3]!.playerId = guest2;
    expect(accountAPlayerId).toBeTruthy();

    clockMs += MATCH_CONFIG.previewDurationMs;

    // Every actor attacks every OTHER actor's match and wallet
    for (const attacker of actors) {
      for (const victim of actors) {
        if (attacker === victim) continue;

        const attackHeaders = attacker.headers();
        const matchId = victim.matchId!;
        const promptId = victim.firstPromptId!;
        const ctx = { params: Promise.resolve({ matchId }) };
        const victimPrompt = dataset.prompts.find((p) => p.id === promptId)!;

        // 1. Cannot read, answer, advance, hint, resume, complete, or report victim's match
        expect(
          (
            await getMatchRoute(
              new NextRequest(`${ORIGIN}/api/matches/${matchId}`, {
                headers: attackHeaders,
              }),
              ctx
            )
          ).status,
          `${attacker.name} GET ${victim.name} match`
        ).toBe(403);

        expect(
          (
            await answerMatchRoute(
              new NextRequest(`${ORIGIN}/api/matches/${matchId}/answer`, {
                method: "POST",
                headers: { ...attackHeaders, "content-type": "application/json" },
                body: JSON.stringify({
                  promptId,
                  rawInput: victimPrompt.answers[0]!.canonicalName,
                }),
              }),
              ctx
            )
          ).status,
          `${attacker.name} answer ${victim.name} match`
        ).toBe(403);

        expect(
          (
            await advanceMatchRoute(
              new NextRequest(`${ORIGIN}/api/matches/${matchId}/advance`, {
                method: "POST",
                headers: attackHeaders,
              }),
              ctx
            )
          ).status
        ).toBe(403);

        expect(
          (
            await hintMatchRoute(
              new NextRequest(`${ORIGIN}/api/matches/${matchId}/hint`, {
                method: "POST",
                headers: { ...attackHeaders, "content-type": "application/json" },
                body: JSON.stringify({ promptId }),
              }),
              ctx
            )
          ).status
        ).toBe(403);

        expect(
          (
            await resumeMatchRoute(
              new NextRequest(`${ORIGIN}/api/matches/${matchId}/resume`, {
                method: "POST",
                headers: attackHeaders,
              }),
              ctx
            )
          ).status
        ).toBe(403);

        expect(
          (
            await completeMatchRoute(
              new NextRequest(`${ORIGIN}/api/matches/${matchId}/complete`, {
                method: "POST",
                headers: { ...attackHeaders, "content-type": "application/json" },
                body: JSON.stringify({ forfeit: true }),
              }),
              ctx
            )
          ).status
        ).toBe(403);

        expect(
          (
            await createReportRoute(
              new NextRequest(`${ORIGIN}/api/reports`, {
                method: "POST",
                headers: { ...attackHeaders, "content-type": "application/json" },
                body: JSON.stringify({
                  matchId,
                  promptId,
                  answer: "Spoof Report",
                  note: "",
                }),
              })
            )
          ).status
        ).toBe(403);

        // 2. Account attacker spoofing victim's playerId in x-shooz-client-id header still only reads/mutates OWN wallet/matches
        if (attacker.name.startsWith("Account")) {
          const spoofHeaders = attacker.headers(victim.playerId);
          const wRes = await getWalletRoute(
            new NextRequest(`${ORIGIN}/api/wallet`, { headers: spoofHeaders })
          );
          expect(wRes.status).toBe(200);
          expect(
            ((await wRes.json()) as { wallet: { shoozCoins: number } }).wallet
              .shoozCoins
          ).toBe(attacker.expectedCoins);

          const dailyRes = await getDailyStatusRoute(
            new NextRequest(
              `${ORIGIN}/api/matches/daily-status?clientId=${victim.playerId}`,
              { headers: spoofHeaders }
            )
          );
          expect(((await dailyRes.json()) as { attempt: { matchId: string } }).attempt.matchId).toBe(
            attacker.matchId
          );

          const listRes = await listMatchesRoute(
            new NextRequest(`${ORIGIN}/api/matches?clientId=${victim.playerId}`, {
              headers: spoofHeaders,
            })
          );
          expect(listRes.status).toBe(200);

          // Trying to spend victim's coins/shards via spoofed header only ever hits attacker's own wallet (or fails)
          const pullRes = await gachaPullRoute(
            new NextRequest(`${ORIGIN}/api/gacha/pull`, {
              method: "POST",
              headers: { ...spoofHeaders, "content-type": "application/json" },
              body: JSON.stringify({
                bannerId: ALL_STAR_MIX.id,
                count: 1,
                payWith: "shooz_coins",
                requestId: randomUUID(),
              }),
            })
          );
          expect(pullRes.status).toBe(200);
          attacker.expectedCoins = attacker.expectedCoins! - 100;
        }

        // 3. Guest attacker trying to use an ACCOUNT's playerId in x-shooz-client-id -> 409 GUEST_MOVED on wallet & match!
        if (attacker.name.startsWith("Guest") && victim.name.startsWith("Account")) {
          const spoofAccountHeaders = {
            origin: ORIGIN,
            host: "localhost:3000",
            "x-shooz-client-id": victim.playerId!,
          };
          expect(
            (
              await getWalletRoute(
                new NextRequest(`${ORIGIN}/api/wallet`, {
                  headers: spoofAccountHeaders,
                })
              )
            ).status
          ).toBe(409);
          expect(
            (
              await equipWalletRoute(
                new NextRequest(`${ORIGIN}/api/wallet/equip`, {
                  method: "POST",
                  headers: {
                    ...spoofAccountHeaders,
                    "content-type": "application/json",
                  },
                  body: JSON.stringify({ skinId: "skin-penguin" }),
                })
              )
            ).status
          ).toBe(409);
          expect(
            (
              await gachaShopRoute(
                new NextRequest(`${ORIGIN}/api/gacha/shop`, {
                  method: "POST",
                  headers: {
                    ...spoofAccountHeaders,
                    "content-type": "application/json",
                  },
                  body: JSON.stringify({
                    skinId: "skin-gorilla",
                    requestId: randomUUID(),
                  }),
                })
              )
            ).status
          ).toBe(409);
          expect(
            (
              await getMatchRoute(
                new NextRequest(`${ORIGIN}/api/matches/${matchId}`, {
                  headers: spoofAccountHeaders,
                }),
                ctx
              )
            ).status
          ).toBe(409);
        }

        // 4. New PB10 step 5 account routes cannot be abused cross-player
        if (attacker.name.startsWith("Guest")) {
          // Guests cannot start, rename, or delete any account (even spoofing an account's playerId)
          expect(
            (
              await startAccountRoute(
                new NextRequest(`${ORIGIN}/api/account/start`, {
                  method: "POST",
                  headers: {
                    ...attacker.headers(victim.playerId),
                    "content-type": "application/json",
                  },
                  body: JSON.stringify({ choice: "bring", displayName: "SpoofGuest9" }),
                })
              )
            ).status
          ).toBe(401);
          expect(
            (
              await changeNameRoute(
                new NextRequest(`${ORIGIN}/api/account/name`, {
                  method: "POST",
                  headers: {
                    ...attacker.headers(victim.playerId),
                    "content-type": "application/json",
                  },
                  body: JSON.stringify({ displayName: "SpoofGuest9" }),
                })
              )
            ).status
          ).toBe(401);
          expect(
            (
              await deleteAccountRoute(
                new NextRequest(`${ORIGIN}/api/account/delete`, {
                  method: "POST",
                  headers: {
                    ...attacker.headers(victim.playerId),
                    "content-type": "application/json",
                  },
                  body: JSON.stringify({ displayName: "AttackerA_1" }),
                })
              )
            ).status
          ).toBe(401);
        } else if (attacker.name.startsWith("Account")) {
          // Already-started account cannot hijack another player's guest via /api/account/start
          const hijackStart = await startAccountRoute(
            new NextRequest(`${ORIGIN}/api/account/start`, {
              method: "POST",
              headers: {
                ...attacker.headers(victim.playerId),
                "content-type": "application/json",
              },
              body: JSON.stringify({ choice: "bring", displayName: "Hijack_99" }),
            })
          );
          expect(hijackStart.status).toBe(409);
          expect(await hijackStart.json()).toMatchObject({
            error: { code: "ACCOUNT_HAS_COLLECTION" },
          });

          // Account cannot claim the other account's displayName via /api/account/name
          if (victim.name.startsWith("Account")) {
            const victimName =
              victim.name === "AccountA" ? "AttackerA_1" : "AttackerB_2";
            const stealName = await changeNameRoute(
              new NextRequest(`${ORIGIN}/api/account/name`, {
                method: "POST",
                headers: {
                  ...attacker.headers(),
                  "content-type": "application/json",
                },
                body: JSON.stringify({ displayName: victimName.toLowerCase() }),
              })
            );
            expect(stealName.status).toBe(409);
            expect(await stealName.json()).toMatchObject({
              error: { code: "NAME_TAKEN" },
            });

            // Account cannot delete the other account by passing the victim's displayName
            const delVictim = await deleteAccountRoute(
              new NextRequest(`${ORIGIN}/api/account/delete`, {
                method: "POST",
                headers: {
                  ...attacker.headers(victim.playerId),
                  "content-type": "application/json",
                },
                body: JSON.stringify({ displayName: victimName }),
              })
            );
            expect(delVictim.status).toBe(400);
            expect(await delVictim.json()).toMatchObject({
              error: { code: "DISPLAY_NAME_MISMATCH" },
            });
          }
        }
      }
    }

    // Confirm every victim's wallet balance remained intact throughout all attacks
    for (const actor of actors) {
      const wRes = await getWalletRoute(
        new NextRequest(`${ORIGIN}/api/wallet`, { headers: actor.headers() })
      );
      expect(wRes.status).toBe(200);
      expect(
        ((await wRes.json()) as { wallet: { shoozCoins: number } }).wallet
          .shoozCoins
      ).toBe(actor.expectedCoins);
    }
  });
});
