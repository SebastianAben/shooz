import { randomUUID } from "node:crypto";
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
import { CHRISTMAS_PRESENT_TICKETS, christmasSeasonAt } from "@/contracts/christmasSeason";
import { DEVICE_ID_COOKIE } from "@/contracts/gacha";
import { MATCH_CONFIG } from "@/contracts/game";
import {
  answerPickCounts,
  authAccounts,
  authSessions,
  authUsers,
  closeDb,
  matches,
  missingAnswerReports,
  players,
  wallets,
} from "@/db";
import { renameAccountDisplayName } from "@/db/accountRename";
import { cleanOldGuests } from "@/db/cleanGuests";
import { ALL_STAR_MIX } from "@/repositories/local/gachaBanners";
import { SESSION_MARKER_COOKIE, resetAuthForTesting } from "@/server/auth";
import {
  PLAYER_TAG_HEADER,
  computePlayerTag,
  deleteAccountInDb,
  runWithResolvedPlayer,
  startAccountInDb,
} from "@/server/identity";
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
const AUTH_SECRET = "test-only-better-auth-secret-32-chars-minimum-0002";
const GOOGLE_CLIENT_ID = "fake-google-client-id";
const GOOGLE_CLIENT_SECRET = "fake-google-client-secret";

interface FakeGoogleClaims {
  readonly iss: string;
  readonly aud: string;
  readonly sub: string;
  readonly email: string;
  readonly email_verified: boolean;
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
  };
}

type CookieJar = ReturnType<typeof makeCookieJar>;

describePg("PB10 step 5: PostgreSQL account setup, bring/fresh, display names, tagging, delete, and cleanup", () => {
  let pgHandle: TestPgHandle;
  let realFetch: typeof fetch;
  let activeGoogleClaims: FakeGoogleClaims;
  let clockMs = Date.parse("2026-12-10T12:00:00.000Z");

  function stubAuthEnv(): void {
    vi.stubEnv("DATABASE_URL", TEST_DATABASE_URL);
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
          access_token: "ACCESS-SECRET",
          refresh_token: "REFRESH-SECRET",
          expires_in: 3599,
          scope: "openid email",
          token_type: "Bearer",
          id_token: `${b64url({ alg: "RS256", kid: "k1" })}.${b64url(
            activeGoogleClaims
          )}.sig`,
        });
      }
      throw new Error(`Blocked unexpected network call: ${url} (${init?.method ?? "GET"})`);
    }) as typeof fetch;
  }

  async function signIn(
    jar: CookieJar,
    sub: string,
    email: string
  ): Promise<void> {
    activeGoogleClaims = {
      iss: "https://accounts.google.com",
      aud: GOOGLE_CLIENT_ID,
      sub,
      email,
      email_verified: true,
      name: "Should Never Be Used",
      iat: 1,
      exp: 9_999_999_999,
    };
    const startRes = jar.capture(
      await authPostRoute(
        new NextRequest(`${ORIGIN}/api/auth/sign-in/social`, {
          method: "POST",
          headers: {
            origin: ORIGIN,
            host: "localhost:3000",
            "content-type": "application/json",
            cookie: jar.header(),
          },
          body: JSON.stringify({ provider: "google", callbackURL: "/" }),
        }),
        { params: Promise.resolve({ all: ["sign-in", "social"] }) }
      )
    );
    expect(startRes.status).toBe(200);
    const { url } = (await startRes.json()) as { url: string };
    const state = new URL(url).searchParams.get("state")!;
    const cbRes = jar.capture(
      await authGetRoute(
        new NextRequest(
          `${ORIGIN}/api/auth/callback/google?code=c&state=${encodeURIComponent(state)}`,
          { headers: { host: "localhost:3000", cookie: jar.header() } }
        ),
        { params: Promise.resolve({ all: ["callback", "google"] }) }
      )
    );
    expect(cbRes.status).toBe(302);
  }

  async function sumAllWallets() {
    const rows = await pgHandle.db.select().from(wallets);
    return rows.reduce(
      (acc, w) => ({
        coins: acc.coins + w.shoozCoins,
        tickets: acc.tickets + w.gachaTickets,
        shards: acc.shards + w.jerseyShards,
        skins: acc.skins + w.ownedSkinIds.length,
      }),
      { coins: 0, tickets: 0, shards: 0, skins: 0 }
    );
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

  it("blocks every player route with 409 ACCOUNT_SETUP_NEEDED until start, and returns guest preview or null on GET /api/account without leaking IDs/email (S1)", async () => {
    const jar = makeCookieJar();
    await signIn(jar, "sub-s1", "s1-secret@example.test");

    // Still 0 player rows — resolvePlayer must NOT auto-create one
    const headers = {
      origin: ORIGIN,
      host: "localhost:3000",
      cookie: jar.header(),
      "content-type": "application/json",
    };

    const playerRouteChecks: Array<Promise<Response>> = [
      getWalletRoute(new NextRequest(`${ORIGIN}/api/wallet`, { headers })),
      equipWalletRoute(new NextRequest(`${ORIGIN}/api/wallet/equip`, { method: "POST", headers, body: JSON.stringify({ skinId: "skin-penguin" }) })),
      devWalletRoute(new NextRequest(`${ORIGIN}/api/wallet/dev`, { method: "POST", headers, body: JSON.stringify({ action: "add_coins" }) })),
      gachaPullRoute(new NextRequest(`${ORIGIN}/api/gacha/pull`, { method: "POST", headers, body: JSON.stringify({ bannerId: ALL_STAR_MIX.id, count: 1, payWith: "shooz_coins", requestId: randomUUID() }) })),
      gachaShopRoute(new NextRequest(`${ORIGIN}/api/gacha/shop`, { method: "POST", headers, body: JSON.stringify({ skinId: "skin-gorilla", requestId: randomUUID() }) })),
      listMatchesRoute(new NextRequest(`${ORIGIN}/api/matches`, { headers })),
      createMatchRoute(new NextRequest(`${ORIGIN}/api/matches`, { method: "POST", headers, body: JSON.stringify({ mode: "casual", theme: "matchday" }) })),
      getDailyStatusRoute(new NextRequest(`${ORIGIN}/api/matches/daily-status`, { headers })),
      getMatchRoute(new NextRequest(`${ORIGIN}/api/matches/m-1`, { headers }), { params: Promise.resolve({ matchId: "m-1" }) }),
      advanceMatchRoute(new NextRequest(`${ORIGIN}/api/matches/m-1/advance`, { method: "POST", headers }), { params: Promise.resolve({ matchId: "m-1" }) }),
      answerMatchRoute(new NextRequest(`${ORIGIN}/api/matches/m-1/answer`, { method: "POST", headers, body: JSON.stringify({ promptId: "p-1", rawInput: "a" }) }), { params: Promise.resolve({ matchId: "m-1" }) }),
      completeMatchRoute(new NextRequest(`${ORIGIN}/api/matches/m-1/complete`, { method: "POST", headers }), { params: Promise.resolve({ matchId: "m-1" }) }),
      hintMatchRoute(new NextRequest(`${ORIGIN}/api/matches/m-1/hint`, { method: "POST", headers, body: JSON.stringify({ promptId: "p-1" }) }), { params: Promise.resolve({ matchId: "m-1" }) }),
      resumeMatchRoute(new NextRequest(`${ORIGIN}/api/matches/m-1/resume`, { method: "POST", headers }), { params: Promise.resolve({ matchId: "m-1" }) }),
      createReportRoute(new NextRequest(`${ORIGIN}/api/reports`, { method: "POST", headers, body: JSON.stringify({ matchId: "m-1", promptId: "p-1", answer: "x", note: "" }) })),
    ];

    for (const promise of playerRouteChecks) {
      const res = await promise;
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: { code: "ACCOUNT_SETUP_NEEDED" } });
    }
    expect(await pgHandle.db.select().from(players)).toHaveLength(0);

    // 1. GET /api/account with NO guest row -> guest: null
    const noGuestId = randomUUID();
    const acctNoGuestRes = await getAccountRoute(
      new NextRequest(`${ORIGIN}/api/account`, {
        headers: { cookie: jar.header(), "x-shooz-client-id": noGuestId },
      })
    );
    expect(acctNoGuestRes.status).toBe(200);
    const noGuestText = await acctNoGuestRes.text();
    const [userRow] = await pgHandle.db.select().from(authUsers);
    expect(noGuestText).not.toContain(userRow!.id);
    expect(noGuestText).not.toContain(noGuestId);
    expect(noGuestText).not.toContain("s1-secret@example.test");
    expect(noGuestText).not.toContain("Should Never Be Used");
    const noGuestJson = JSON.parse(noGuestText) as Record<string, unknown>;
    expect(noGuestJson).toMatchObject({
      accountsEnabled: true,
      signedIn: true,
      setupNeeded: true,
      guest: null,
    });
    expect(typeof noGuestJson.suggestedDisplayName).toBe("string");

    // 2. Guest with a players row + untouched default wallet and 0 matches -> guest: null
    const untouchedGuestId = randomUUID();
    await pgHandle.db.insert(players).values({ id: untouchedGuestId });
    await pgHandle.db.insert(wallets).values({
      playerId: untouchedGuestId,
      shoozCoins: 300,
      gachaTickets: 1,
      jerseyShards: 0,
      equippedSkinId: "skin-penguin",
      ownedSkinIds: ["skin-penguin"],
      pityByBanner: {},
      paidMatchIds: [],
      recentRequests: [],
      importedLegacy: false,
    });
    const untouchedRes = await getAccountRoute(
      new NextRequest(`${ORIGIN}/api/account`, {
        headers: { cookie: jar.header(), "x-shooz-client-id": untouchedGuestId },
      })
    );
    expect((await untouchedRes.json()).guest).toBeNull();

    // 2b. Guest with a match and untouched default wallet -> guest preview IS shown
    const matchOnlyGuestId = randomUUID();
    const mOnlyRes = await createMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          host: "localhost:3000",
          "x-shooz-client-id": matchOnlyGuestId,
          "content-type": "application/json",
        },
        body: JSON.stringify({ mode: "casual", theme: "matchday" }),
      })
    );
    expect(mOnlyRes.status).toBe(201);
    const matchOnlyAcctRes = await getAccountRoute(
      new NextRequest(`${ORIGIN}/api/account`, {
        headers: { cookie: jar.header(), "x-shooz-client-id": matchOnlyGuestId },
      })
    );
    // The routes run on the real clock, and in the season the present is in every wallet.
    const startTickets = 1 + (christmasSeasonAt(new Date()) ? CHRISTMAS_PRESENT_TICKETS : 0);
    expect((await matchOnlyAcctRes.json()).guest).toEqual({
      shoozCoins: 300,
      gachaTickets: startTickets,
      jerseyShards: 0,
      ownedSkinIds: ["skin-penguin"],
      equippedSkinId: "skin-penguin",
    });

    // 3. Guest with progress -> guest preview returned (without IDs!)
    const activeGuestId = randomUUID();
    const addRes = await devWalletRoute(
      new NextRequest(`${ORIGIN}/api/wallet/dev`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          host: "localhost:3000",
          "x-shooz-client-id": activeGuestId,
          "content-type": "application/json",
        },
        body: JSON.stringify({ action: "add_coins" }),
      })
    );
    expect(addRes.status).toBe(200);

    const withGuestRes = await getAccountRoute(
      new NextRequest(`${ORIGIN}/api/account`, {
        headers: { cookie: jar.header(), "x-shooz-client-id": activeGuestId },
      })
    );
    expect(withGuestRes.status).toBe(200);
    const withGuestText = await withGuestRes.text();
    expect(withGuestText).not.toContain(activeGuestId);
    expect(JSON.parse(withGuestText)).toMatchObject({
      accountsEnabled: true,
      signedIn: true,
      setupNeeded: true,
      guest: {
        shoozCoins: 1300,
        gachaTickets: startTickets,
        jerseyShards: 500,
        ownedSkinIds: ["skin-penguin"],
        equippedSkinId: "skin-penguin",
      },
    });
  });

  it("moves guest in place on bring, preserves wallet totals, idempotency (pull, paid match, Daily), and clears shooz_device_id cookie (S2)", async () => {
    const dataset = loadCuratedDataset({ bypassCache: true });
    const guestId = randomUUID();
    const pullRequestId = randomUUID();

    // Guest gets coins, pulls once, and completes today's Daily match
    await devWalletRoute(
      new NextRequest(`${ORIGIN}/api/wallet/dev`, {
        method: "POST",
        headers: { origin: ORIGIN, host: "localhost:3000", "x-shooz-client-id": guestId, "content-type": "application/json" },
        body: JSON.stringify({ action: "add_coins" }),
      })
    );
    const pullBeforeRes = await gachaPullRoute(
      new NextRequest(`${ORIGIN}/api/gacha/pull`, {
        method: "POST",
        headers: { origin: ORIGIN, host: "localhost:3000", "x-shooz-client-id": guestId, "content-type": "application/json" },
        body: JSON.stringify({ bannerId: ALL_STAR_MIX.id, count: 1, payWith: "shooz_coins", requestId: pullRequestId }),
      })
    );
    expect(pullBeforeRes.status).toBe(200);
    const pullBeforeJson = (await pullBeforeRes.json()) as { items: unknown[]; wallet: { shoozCoins: number } };
    const guestTagBefore = pullBeforeRes.headers.get(PLAYER_TAG_HEADER);
    expect(guestTagBefore).toBe(computePlayerTag(guestId));

    // Play and complete today's Daily as guest
    const dailyCreateRes = await createMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches`, {
        method: "POST",
        headers: { origin: ORIGIN, host: "localhost:3000", "x-shooz-client-id": guestId, "content-type": "application/json" },
        body: JSON.stringify({ mode: "daily", theme: "matchday" }),
      })
    );
    expect(dailyCreateRes.status).toBe(201);
    const dailyCreated = (await dailyCreateRes.json()) as { matchId: string; prompts: { id: string }[] };
    clockMs += MATCH_CONFIG.previewDurationMs;
    const p0 = dataset.prompts.find((p) => p.id === dailyCreated.prompts[0]!.id)!;
    await answerMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches/${dailyCreated.matchId}/answer`, {
        method: "POST",
        headers: { origin: ORIGIN, host: "localhost:3000", "x-shooz-client-id": guestId, "content-type": "application/json" },
        body: JSON.stringify({ promptId: p0.id, rawInput: p0.answers[0]!.canonicalName }),
      }),
      { params: Promise.resolve({ matchId: dailyCreated.matchId }) }
    );
    const dailyCompleteRes = await completeMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches/${dailyCreated.matchId}/complete`, {
        method: "POST",
        headers: { origin: ORIGIN, host: "localhost:3000", "x-shooz-client-id": guestId, "content-type": "application/json" },
        body: JSON.stringify({ forfeit: true }),
      }),
      { params: Promise.resolve({ matchId: dailyCreated.matchId }) }
    );
    expect(dailyCompleteRes.status).toBe(200);

    const totalsBefore = await sumAllWallets();

    // Sign in and bring the guest
    const jar = makeCookieJar();
    jar.set(DEVICE_ID_COOKIE, guestId);
    await signIn(jar, "sub-bring", "bring@example.test");

    const bringRes = jar.capture(
      await startAccountRoute(
        new NextRequest(`${ORIGIN}/api/account/start`, {
          method: "POST",
          headers: {
            origin: ORIGIN,
            host: "localhost:3000",
            cookie: jar.header(),
            "x-shooz-client-id": guestId,
            "content-type": "application/json",
          },
          body: JSON.stringify({ choice: "bring", displayName: "Striker_10" }),
        })
      )
    );
    expect(bringRes.status).toBe(200);
    expect(await bringRes.json()).toEqual({ ok: true, choice: "bring", displayName: "Striker_10" });
    // Tag stays identical after bring because playerId stayed identical!
    expect(bringRes.headers.get(PLAYER_TAG_HEADER)).toBe(guestTagBefore);
    // shooz_device_id cookie was cleared!
    expect(jar.get(DEVICE_ID_COOKIE)).toBeUndefined();

    // Exact totals across all wallets equal before and after
    expect(await sumAllWallets()).toEqual(totalsBefore);
    const [movedPlayer] = await pgHandle.db.select().from(players).where(eq(players.id, guestId));
    expect(movedPlayer?.userId).toBeTruthy();
    expect(movedPlayer?.displayName).toBe("Striker_10");

    // Repeat old pull requestId under the account -> returns same items, does NOT spend again
    const repeatPullRes = await gachaPullRoute(
      new NextRequest(`${ORIGIN}/api/gacha/pull`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          host: "localhost:3000",
          cookie: jar.header(),
          [PLAYER_TAG_HEADER]: guestTagBefore!,
          "content-type": "application/json",
        },
        body: JSON.stringify({ bannerId: ALL_STAR_MIX.id, count: 1, payWith: "shooz_coins", requestId: pullRequestId }),
      })
    );
    expect(repeatPullRes.status).toBe(200);
    const repeatPullJson = (await repeatPullRes.json()) as { items: unknown[] };
    expect(repeatPullJson.items).toEqual(pullBeforeJson.items);
    expect(await sumAllWallets()).toEqual(totalsBefore);

    // Repeat complete on already-paid match -> does NOT pay again
    const repeatCompleteRes = await completeMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches/${dailyCreated.matchId}/complete`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          host: "localhost:3000",
          cookie: jar.header(),
          "content-type": "application/json",
        },
        body: JSON.stringify({ forfeit: true }),
      }),
      { params: Promise.resolve({ matchId: dailyCreated.matchId }) }
    );
    expect(repeatCompleteRes.status).toBe(200);
    expect(await sumAllWallets()).toEqual(totalsBefore);

    // Today's Daily cannot be played again under the account
    const replayDailyRes = await createMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          host: "localhost:3000",
          cookie: jar.header(),
          "content-type": "application/json",
        },
        body: JSON.stringify({ mode: "daily", theme: "matchday" }),
      })
    );
    expect(replayDailyRes.status).toBe(409);
    expect(await replayDailyRes.json()).toMatchObject({
      error: { code: "DAILY_ALREADY_PLAYED" },
    });
  });

  it("handles fresh start leaving guest untouched, idempotency on repeats, conflicts on different choices, and rollback on crash inside bring (S2)", async () => {
    const guestId = randomUUID();
    await devWalletRoute(
      new NextRequest(`${ORIGIN}/api/wallet/dev`, {
        method: "POST",
        headers: { origin: ORIGIN, host: "localhost:3000", "x-shooz-client-id": guestId, "content-type": "application/json" },
        body: JSON.stringify({ action: "add_coins" }),
      })
    );
    const totalsBefore = await sumAllWallets();

    // 1. Crash inside bring transaction -> leaves everything as before
    const jarCrash = makeCookieJar();
    await signIn(jarCrash, "sub-crash", "crash@example.test");
    const [crashUser] = await pgHandle.db
      .select()
      .from(authUsers)
      .where(eq(authUsers.email, "crash@example.test"));

    await expect(
      startAccountInDb(
        pgHandle.db,
        {
          userId: crashUser!.id,
          choice: "bring",
          displayName: "CrashProof1",
          guestId,
        },
        {
          beforeCommit: () => {
            throw new Error("Simulated crash mid-bring");
          },
        }
      )
    ).rejects.toMatchObject({ statusCode: 503, code: "DATABASE_UNAVAILABLE" });

    // Guest is still unmoved, account still in setup, totals untouched
    const [guestAfterCrash] = await pgHandle.db.select().from(players).where(eq(players.id, guestId));
    expect(guestAfterCrash?.userId).toBeNull();
    expect(guestAfterCrash?.displayName).toBeNull();
    expect(await pgHandle.db.select().from(players).where(eq(players.userId, crashUser!.id))).toHaveLength(0);
    expect(await sumAllWallets()).toEqual(totalsBefore);

    // 2. Fresh start leaves guest untouched and returns new tag
    const freshRes = await startAccountRoute(
      new NextRequest(`${ORIGIN}/api/account/start`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          host: "localhost:3000",
          cookie: jarCrash.header(),
          "x-shooz-client-id": guestId,
          "content-type": "application/json",
        },
        body: JSON.stringify({ choice: "fresh", displayName: "Fresh_99" }),
      })
    );
    expect(freshRes.status).toBe(200);
    expect(freshRes.headers.get(PLAYER_TAG_HEADER)).not.toBe(computePlayerTag(guestId));

    // Repeat same fresh choice -> idempotent 200
    const repeatFreshRes = await startAccountRoute(
      new NextRequest(`${ORIGIN}/api/account/start`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          host: "localhost:3000",
          cookie: jarCrash.header(),
          "content-type": "application/json",
        },
        body: JSON.stringify({ choice: "fresh", displayName: "fresh_99" }),
      })
    );
    expect(repeatFreshRes.status).toBe(200);
    expect(await repeatFreshRes.json()).toEqual({ ok: true, choice: "fresh", displayName: "Fresh_99" });

    // Different choice (bring) or different name -> 409 ACCOUNT_HAS_COLLECTION, nothing changed
    const diffChoiceRes = await startAccountRoute(
      new NextRequest(`${ORIGIN}/api/account/start`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          host: "localhost:3000",
          cookie: jarCrash.header(),
          "x-shooz-client-id": guestId,
          "content-type": "application/json",
        },
        body: JSON.stringify({ choice: "bring", displayName: "Fresh_99" }),
      })
    );
    expect(diffChoiceRes.status).toBe(409);
    expect(await diffChoiceRes.json()).toMatchObject({ error: { code: "ACCOUNT_HAS_COLLECTION" } });

    const diffNameRes = await startAccountRoute(
      new NextRequest(`${ORIGIN}/api/account/start`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          host: "localhost:3000",
          cookie: jarCrash.header(),
          "content-type": "application/json",
        },
        body: JSON.stringify({ choice: "fresh", displayName: "Other_88" }),
      })
    );
    expect(diffNameRes.status).toBe(409);
    expect(await diffNameRes.json()).toMatchObject({ error: { code: "ACCOUNT_HAS_COLLECTION" } });

    // Guest is completely untouched and still works after sign-out
    const guestWalletRes = await getWalletRoute(
      new NextRequest(`${ORIGIN}/api/wallet`, { headers: { "x-shooz-client-id": guestId } })
    );
    expect(guestWalletRes.status).toBe(200);
    expect((await guestWalletRes.json()).wallet.shoozCoins).toBe(1300);
    expect(await sumAllWallets()).toEqual(totalsBefore);
  });

  it("handles real lock races on bring: two accounts racing same guest, two tabs racing same account, and guest write in progress (S2)", async () => {
    // Race 1: Two accounts racing to bring the SAME guest, verified waiting via pg_stat_activity
    const guest1 = randomUUID();
    await devWalletRoute(
      new NextRequest(`${ORIGIN}/api/wallet/dev`, {
        method: "POST",
        headers: { origin: ORIGIN, host: "localhost:3000", "x-shooz-client-id": guest1, "content-type": "application/json" },
        body: JSON.stringify({ action: "add_coins" }),
      })
    );

    const jarA = makeCookieJar();
    const jarB = makeCookieJar();
    await signIn(jarA, "sub-race-a", "race-a@example.test");
    await signIn(jarB, "sub-race-b", "race-b@example.test");
    const [userA] = await pgHandle.db.select().from(authUsers).where(eq(authUsers.email, "race-a@example.test"));
    const [userB] = await pgHandle.db.select().from(authUsers).where(eq(authUsers.email, "race-b@example.test"));

    let releaseFirstBring!: () => void;
    let markFirstLocked!: () => void;
    const firstLocked = new Promise<void>((r) => {
      markFirstLocked = r;
    });

    const firstBringPromise = startAccountInDb(
      pgHandle.db,
      { userId: userA!.id, choice: "bring", displayName: "WinnerA1", guestId: guest1 },
      {
        beforeCommit: async () => {
          markFirstLocked();
          await new Promise<void>((r) => {
            releaseFirstBring = r;
          });
        },
      }
    );
    await firstLocked;

    const secondBringRefused = expect(
      startAccountInDb(pgHandle.db, {
        userId: userB!.id,
        choice: "bring",
        displayName: "LoserB2",
        guestId: guest1,
      })
    ).rejects.toMatchObject({ statusCode: 409, code: "GUEST_MOVED" });

    try {
      await vi.waitFor(
        async () => {
          const waiting = await pgHandle.db.execute(
            sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event IN ('advisory', 'transactionid', 'tuple') AND query NOT LIKE '%pg_advisory_lock(%'`
          );
          expect(waiting.rows[0]?.n).toBeGreaterThanOrEqual(1);
        },
        { timeout: 2_000 }
      );
    } finally {
      releaseFirstBring();
    }

    const firstResult = await firstBringPromise;
    expect(firstResult.displayName).toBe("WinnerA1");
    await secondBringRefused;

    // Loser B is still in setup (no player row)!
    const acctBRes = await getAccountRoute(
      new NextRequest(`${ORIGIN}/api/account`, {
        headers: { cookie: jarB.header(), "x-shooz-client-id": guest1 },
      })
    );
    expect(await acctBRes.json()).toMatchObject({ setupNeeded: true, guest: null });

    // Race 2: Repeat bring after lost answer on Account A -> idempotent 200; fresh on Account A -> 409 ACCOUNT_HAS_COLLECTION
    const repeatBring = await startAccountRoute(
      new NextRequest(`${ORIGIN}/api/account/start`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          host: "localhost:3000",
          cookie: jarA.header(),
          "x-shooz-client-id": guest1,
          "content-type": "application/json",
        },
        body: JSON.stringify({ choice: "bring", displayName: "WinnerA1" }),
      })
    );
    expect(repeatBring.status).toBe(200);

    const switchToFresh = await startAccountRoute(
      new NextRequest(`${ORIGIN}/api/account/start`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          host: "localhost:3000",
          cookie: jarA.header(),
          "content-type": "application/json",
        },
        body: JSON.stringify({ choice: "fresh", displayName: "WinnerA1" }),
      })
    );
    expect(switchToFresh.status).toBe(409);
    expect(await switchToFresh.json()).toMatchObject({ error: { code: "ACCOUNT_HAS_COLLECTION" } });

    // Race 3: Guest write in progress (holding players row lock) while bring runs -> bring waits in pg_stat_activity
    const guest2 = randomUUID();
    await devWalletRoute(
      new NextRequest(`${ORIGIN}/api/wallet/dev`, {
        method: "POST",
        headers: { origin: ORIGIN, host: "localhost:3000", "x-shooz-client-id": guest2, "content-type": "application/json" },
        body: JSON.stringify({ action: "add_coins" }),
      })
    );

    let releaseGuestWrite!: () => void;
    const guestLockHeld = new Promise<void>((resolve) => {
      void pgHandle.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT id FROM players WHERE id = ${guest2} FOR UPDATE`);
        resolve();
        await new Promise<void>((r) => {
          releaseGuestWrite = r;
        });
        await tx
          .update(wallets)
          .set({ shoozCoins: 2500 })
          .where(eq(wallets.playerId, guest2));
      });
    });
    await guestLockHeld;

    const bringWaitsPromise = startAccountRoute(
      new NextRequest(`${ORIGIN}/api/account/start`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          host: "localhost:3000",
          cookie: jarB.header(),
          "x-shooz-client-id": guest2,
          "content-type": "application/json",
        },
        body: JSON.stringify({ choice: "bring", displayName: "WaitedB2" }),
      })
    );

    try {
      await vi.waitFor(
        async () => {
          const waiting = await pgHandle.db.execute(
            sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event IN ('transactionid', 'tuple')`
          );
          expect(waiting.rows[0]?.n).toBeGreaterThanOrEqual(1);
        },
        { timeout: 2_000 }
      );
    } finally {
      releaseGuestWrite();
    }

    const bringWaitedRes = await bringWaitsPromise;
    expect(bringWaitedRes.status).toBe(200);
    const [walletAfterWait] = await pgHandle.db.select().from(wallets).where(eq(wallets.playerId, guest2));
    expect(walletAfterWait?.shoozCoins).toBe(2500);

    // Race 4: Two tabs calling start concurrently for the SAME account -> one result
    const jarC = makeCookieJar();
    await signIn(jarC, "sub-race-c", "race-c@example.test");
    const [tab1, tab2] = await Promise.all([
      startAccountRoute(
        new NextRequest(`${ORIGIN}/api/account/start`, {
          method: "POST",
          headers: { origin: ORIGIN, host: "localhost:3000", cookie: jarC.header(), "content-type": "application/json" },
          body: JSON.stringify({ choice: "fresh", displayName: "TwoTabs99" }),
        })
      ),
      startAccountRoute(
        new NextRequest(`${ORIGIN}/api/account/start`, {
          method: "POST",
          headers: { origin: ORIGIN, host: "localhost:3000", cookie: jarC.header(), "content-type": "application/json" },
          body: JSON.stringify({ choice: "fresh", displayName: "TwoTabs99" }),
        })
      ),
    ]);
    expect(tab1.status).toBe(200);
    expect(tab2.status).toBe(200);
    expect(tab1.headers.get(PLAYER_TAG_HEADER)).toBe(tab2.headers.get(PLAYER_TAG_HEADER));
  });

  it("continues a mid-match bring under the account paying coins once, and carries coinsPending along (S2)", async () => {
    const dataset = loadCuratedDataset({ bypassCache: true });
    const guestId = randomUUID();

    // Start casual match as guest and answer prompt 0
    const createRes = await createMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches`, {
        method: "POST",
        headers: { origin: ORIGIN, host: "localhost:3000", "x-shooz-client-id": guestId, "content-type": "application/json" },
        body: JSON.stringify({ mode: "casual", theme: "matchday" }),
      })
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { matchId: string; prompts: { id: string }[] };

    clockMs += MATCH_CONFIG.previewDurationMs;
    const prompt0 = dataset.prompts.find((p) => p.id === created.prompts[0]!.id)!;
    const ansRes = await answerMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches/${created.matchId}/answer`, {
        method: "POST",
        headers: { origin: ORIGIN, host: "localhost:3000", "x-shooz-client-id": guestId, "content-type": "application/json" },
        body: JSON.stringify({ promptId: prompt0.id, rawInput: prompt0.answers[0]!.canonicalName }),
      }),
      { params: Promise.resolve({ matchId: created.matchId }) }
    );
    expect(ansRes.status).toBe(200);

    // Also create a second completed match with coinsPending = true (simulating crash before wallet credit)
    const pendingMatchId = `pending-${randomUUID()}`;
    await pgHandle.db.insert(matches).values({
      id: pendingMatchId,
      playerId: guestId,
      mode: "casual",
      dailyDateUtc: null,
      startedAt: new Date(clockMs - 60_000),
      lastActivityAt: new Date(clockMs - 30_000),
      completedAt: new Date(clockMs - 30_000),
      baseScore: 500,
      totalScore: 500,
      leftEarly: false,
      coinsPending: true,
      allPromptsAnswered: true,
      state: {
        matchId: pendingMatchId,
        clientId: null,
        mode: "casual",
        theme: "matchday",
        equippedSkinId: "skin-penguin",
        skinBonusActive: true,
        promptIds: [prompt0.id],
        currentPromptIndex: 0,
        promptStartedAtMs: clockMs - 60_000,
        previewEndsAtMs: clockMs - 57_000,
        answerDeadlineMs: clockMs - 32_000,
        answerDurationMs: 25_000,
        hintUsed: false,
        rarityUpgradeUsed: false,
        animationSelector: { lastVariant: null, lastAnimationByOutcome: {} },
        results: [],
        baseScore: 500,
        skinBonusScore: 0,
        totalScore: 500,
        dailyDateUtc: null,
        startedAtIso: new Date(clockMs - 60_000).toISOString(),
        completedAtIso: new Date(clockMs - 30_000).toISOString(),
        coinsPending: true,
        summary: {
          matchId: pendingMatchId,
          mode: "casual",
          totalPrompts: 1,
          correctCount: 1,
          baseScore: 500,
          skinBonusScore: 0,
          totalScore: 500,
          maxBaseScore: 1000,
          skinBonusActive: true,
          equippedSkinId: "skin-penguin",
          shoozCoinsEarned: 75,
          gachaTicketsEarned: 0,
          results: [],
          dailyDateUtc: null,
          completedAtIso: new Date(clockMs - 30_000).toISOString(),
        },
      },
    });

    // Bring guest mid-match
    const jar = makeCookieJar();
    await signIn(jar, "sub-midmatch", "midmatch@example.test");
    const bringRes = await startAccountRoute(
      new NextRequest(`${ORIGIN}/api/account/start`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          host: "localhost:3000",
          cookie: jar.header(),
          "x-shooz-client-id": guestId,
          "content-type": "application/json",
        },
        body: JSON.stringify({ choice: "bring", displayName: "MidMatch7" }),
      })
    );
    expect(bringRes.status).toBe(200);

    // Complete the in-progress match under the account
    const completeRes = await completeMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches/${created.matchId}/complete`, {
        method: "POST",
        headers: { origin: ORIGIN, host: "localhost:3000", cookie: jar.header(), "content-type": "application/json" },
        body: JSON.stringify({ forfeit: true }),
      }),
      { params: Promise.resolve({ matchId: created.matchId }) }
    );
    expect(completeRes.status).toBe(200);
    const completed = (await completeRes.json()) as { summary: { shoozCoinsEarned: number } };
    expect(completed.summary.shoozCoinsEarned).toBeGreaterThan(0);

    // Reading wallet flushes pending coins once (starting 300 + match coins + 75 pending)
    const w1 = await getWalletRoute(new NextRequest(`${ORIGIN}/api/wallet`, { headers: { cookie: jar.header() } }));
    expect(w1.status).toBe(200);
    const coins1 = ((await w1.json()) as { wallet: { shoozCoins: number } }).wallet.shoozCoins;
    expect(coins1).toBe(300 + completed.summary.shoozCoinsEarned + 75);

    // Reading wallet again and re-completing match pays NOTHING more
    await completeMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches/${created.matchId}/complete`, {
        method: "POST",
        headers: { origin: ORIGIN, host: "localhost:3000", cookie: jar.header(), "content-type": "application/json" },
        body: JSON.stringify({ forfeit: true }),
      }),
      { params: Promise.resolve({ matchId: created.matchId }) }
    );
    const w2 = await getWalletRoute(new NextRequest(`${ORIGIN}/api/wallet`, { headers: { cookie: jar.header() } }));
    expect(((await w2.json()) as { wallet: { shoozCoins: number } }).wallet.shoozCoins).toBe(coins1);
  });

  it("enforces case-insensitive unique display names, 30-day change cooldown, case-only changes, and owner rename script (S3)", async () => {
    const jar1 = makeCookieJar();
    const jar2 = makeCookieJar();
    await signIn(jar1, "sub-n1", "n1@example.test");
    await signIn(jar2, "sub-n2", "n2@example.test");

    const start1 = await startAccountRoute(
      new NextRequest(`${ORIGIN}/api/account/start`, {
        method: "POST",
        headers: { origin: ORIGIN, host: "localhost:3000", cookie: jar1.header(), "content-type": "application/json" },
        body: JSON.stringify({ choice: "fresh", displayName: "Panenka_10" }),
      })
    );
    expect(start1.status).toBe(200);

    // Account 2 tries same name ignoring case -> 409 NAME_TAKEN and stays in setup (no player row!)
    const start2Taken = await startAccountRoute(
      new NextRequest(`${ORIGIN}/api/account/start`, {
        method: "POST",
        headers: { origin: ORIGIN, host: "localhost:3000", cookie: jar2.header(), "content-type": "application/json" },
        body: JSON.stringify({ choice: "fresh", displayName: "panenka_10" }),
      })
    );
    expect(start2Taken.status).toBe(409);
    expect(await start2Taken.json()).toMatchObject({ error: { code: "NAME_TAKEN" } });
    expect(await pgHandle.db.select().from(players)).toHaveLength(1);

    // Account 1 changes ONLY case ("panenka_10") -> start did NOT count as a change, so this succeeds AND starts 30-day cooldown
    const caseOnlyRes = await changeNameRoute(
      new NextRequest(`${ORIGIN}/api/account/name`, {
        method: "POST",
        headers: { origin: ORIGIN, host: "localhost:3000", cookie: jar1.header(), "content-type": "application/json" },
        body: JSON.stringify({ displayName: "panenka_10" }),
      })
    );
    expect(caseOnlyRes.status).toBe(200);
    const caseOnlyJson = (await caseOnlyRes.json()) as { ok: true; displayName: string; nextNameChangeAtIso: string };
    expect(caseOnlyJson.displayName).toBe("panenka_10");
    expect(Number.isFinite(Date.parse(caseOnlyJson.nextNameChangeAtIso))).toBe(true);

    // Immediate second rename -> NAME_CHANGE_TOO_SOON with next possible date
    const tooSoonRes = await changeNameRoute(
      new NextRequest(`${ORIGIN}/api/account/name`, {
        method: "POST",
        headers: { origin: ORIGIN, host: "localhost:3000", cookie: jar1.header(), "content-type": "application/json" },
        body: JSON.stringify({ displayName: "Trivela_7" }),
      })
    );
    expect(tooSoonRes.status).toBe(429);
    const tooSoonJson = (await tooSoonRes.json()) as {
      error: { code: string; details?: { nextChangeAtIso?: string } };
    };
    expect(tooSoonJson.error.code).toBe("NAME_CHANGE_TOO_SOON");
    expect(tooSoonJson.error.details?.nextChangeAtIso).toBe(caseOnlyJson.nextNameChangeAtIso);

    // Owner rename script ignores the 30-day cooldown!
    const renamed = await renameAccountDisplayName(pgHandle.db, "PANENKA_10", "Rabona_99");
    expect(renamed.newDisplayName).toBe("Rabona_99");
    const [playerRow] = await pgHandle.db.select().from(players);
    expect(playerRow?.displayName).toBe("Rabona_99");

    // Backdate display_name_changed_at > 30 days -> player can rename again
    await pgHandle.db
      .update(players)
      .set({ displayNameChangedAt: new Date(Date.now() - 31 * 86_400_000) });
    const after30Res = await changeNameRoute(
      new NextRequest(`${ORIGIN}/api/account/name`, {
        method: "POST",
        headers: { origin: ORIGIN, host: "localhost:3000", cookie: jar1.header(), "content-type": "application/json" },
        body: JSON.stringify({ displayName: "Volley_88" }),
      })
    );
    expect(after30Res.status).toBe(200);
    expect((await after30Res.json()).displayName).toBe("Volley_88");
  });

  it("rejects mutating requests with a mismatched X-Shooz-Player-Tag (409 PLAYER_CHANGED) while allowing omitted tags (S4)", async () => {
    const guestId = randomUUID();
    const jar = makeCookieJar();
    await signIn(jar, "sub-tag", "tag@example.test");
    const startRes = await startAccountRoute(
      new NextRequest(`${ORIGIN}/api/account/start`, {
        method: "POST",
        headers: { origin: ORIGIN, host: "localhost:3000", cookie: jar.header(), "content-type": "application/json" },
        body: JSON.stringify({ choice: "fresh", displayName: "TagCheck1" }),
      })
    );
    const accountTag = startRes.headers.get(PLAYER_TAG_HEADER)!;
    const guestTag = computePlayerTag(guestId);
    expect(accountTag).not.toBe(guestTag);

    // Stale tab holding guestTag tries to pull on account -> 409 PLAYER_CHANGED, wallet untouched
    const wrongTagPull = await gachaPullRoute(
      new NextRequest(`${ORIGIN}/api/gacha/pull`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          host: "localhost:3000",
          cookie: jar.header(),
          [PLAYER_TAG_HEADER]: guestTag,
          "content-type": "application/json",
        },
        body: JSON.stringify({ bannerId: ALL_STAR_MIX.id, count: 1, payWith: "shooz_coins", requestId: randomUUID() }),
      })
    );
    expect(wrongTagPull.status).toBe(409);
    expect(await wrongTagPull.json()).toMatchObject({ error: { code: "PLAYER_CHANGED" } });

    // Wallet still has starting 300 coins
    const wRes = await getWalletRoute(new NextRequest(`${ORIGIN}/api/wallet`, { headers: { cookie: jar.header() } }));
    expect((await wRes.json()).wallet.shoozCoins).toBe(300);

    // Correct tag -> succeeds
    const rightTagPull = await gachaPullRoute(
      new NextRequest(`${ORIGIN}/api/gacha/pull`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          host: "localhost:3000",
          cookie: jar.header(),
          [PLAYER_TAG_HEADER]: accountTag,
          "content-type": "application/json",
        },
        body: JSON.stringify({ bannerId: ALL_STAR_MIX.id, count: 1, payWith: "shooz_coins", requestId: randomUUID() }),
      })
    );
    expect(rightTagPull.status).toBe(200);

    // Omitted tag (old tab) -> still allowed
    const noTagDev = await devWalletRoute(
      new NextRequest(`${ORIGIN}/api/wallet/dev`, {
        method: "POST",
        headers: { origin: ORIGIN, host: "localhost:3000", cookie: jar.header(), "content-type": "application/json" },
        body: JSON.stringify({ action: "add_coins" }),
      })
    );
    expect(noTagDev.status).toBe(200);
  });

  it("deletes account completely (incl. missing-answer reports, keeping answer_pick_counts), enforces 24h login recency, blocks concurrent write resurrection, and allows fresh re-sign-in (S6)", async () => {
    const dataset = loadCuratedDataset({ bypassCache: true });

    // 1. Delete while setup is open (no displayName needed)
    const setupJar = makeCookieJar();
    await signIn(setupJar, "sub-setup-del", "setup-del@example.test");
    const delSetupRes = setupJar.capture(
      await deleteAccountRoute(
        new NextRequest(`${ORIGIN}/api/account/delete`, {
          method: "POST",
          headers: { origin: ORIGIN, host: "localhost:3000", cookie: setupJar.header() },
        })
      )
    );
    expect(delSetupRes.status).toBe(200);
    expect(setupJar.get(SESSION_MARKER_COOKIE)).toBeUndefined();
    expect(await pgHandle.db.select().from(authUsers)).toHaveLength(0);

    // 2. Full account with wallet, match, Daily, answer_pick_counts, and missing_answer_report + bystander guest report
    const bystanderGuest = randomUUID();
    const bystanderMatchRes = await createMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches`, {
        method: "POST",
        headers: { origin: ORIGIN, host: "localhost:3000", "x-shooz-client-id": bystanderGuest, "content-type": "application/json" },
        body: JSON.stringify({ mode: "casual", theme: "matchday" }),
      })
    );
    const bystanderMatch = (await bystanderMatchRes.json()) as { matchId: string; prompts: { id: string }[] };
    await createReportRoute(
      new NextRequest(`${ORIGIN}/api/reports`, {
        method: "POST",
        headers: { origin: ORIGIN, host: "localhost:3000", "x-shooz-client-id": bystanderGuest, "content-type": "application/json" },
        body: JSON.stringify({ matchId: bystanderMatch.matchId, promptId: bystanderMatch.prompts[0]!.id, answer: "Bystander", note: "keep" }),
      })
    );

    const jar = makeCookieJar();
    await signIn(jar, "sub-del-full", "del-full@example.test");
    await startAccountRoute(
      new NextRequest(`${ORIGIN}/api/account/start`, {
        method: "POST",
        headers: { origin: ORIGIN, host: "localhost:3000", cookie: jar.header(), "content-type": "application/json" },
        body: JSON.stringify({ choice: "fresh", displayName: "DeleteMe_1" }),
      })
    );
    await devWalletRoute(
      new NextRequest(`${ORIGIN}/api/wallet/dev`, {
        method: "POST",
        headers: { origin: ORIGIN, host: "localhost:3000", cookie: jar.header(), "content-type": "application/json" },
        body: JSON.stringify({ action: "add_coins" }),
      })
    );
    const mRes = await createMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches`, {
        method: "POST",
        headers: { origin: ORIGIN, host: "localhost:3000", cookie: jar.header(), "content-type": "application/json" },
        body: JSON.stringify({ mode: "daily", theme: "matchday" }),
      })
    );
    const mJson = (await mRes.json()) as { matchId: string; prompts: { id: string }[] };
    clockMs += MATCH_CONFIG.previewDurationMs;
    const p0 = dataset.prompts.find((p) => p.id === mJson.prompts[0]!.id)!;
    await answerMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches/${mJson.matchId}/answer`, {
        method: "POST",
        headers: { origin: ORIGIN, host: "localhost:3000", cookie: jar.header(), "content-type": "application/json" },
        body: JSON.stringify({ promptId: p0.id, rawInput: p0.answers[0]!.canonicalName }),
      }),
      { params: Promise.resolve({ matchId: mJson.matchId }) }
    );
    await createReportRoute(
      new NextRequest(`${ORIGIN}/api/reports`, {
        method: "POST",
        headers: { origin: ORIGIN, host: "localhost:3000", cookie: jar.header(), "content-type": "application/json" },
        body: JSON.stringify({ matchId: mJson.matchId, promptId: p0.id, answer: "My Private Report", note: "free text" }),
      })
    );

    const pickCountBefore = await pgHandle.db.select().from(answerPickCounts);
    expect(pickCountBefore.length).toBeGreaterThan(0);

    // Wrong displayName -> 400 DISPLAY_NAME_MISMATCH
    const wrongNameDel = await deleteAccountRoute(
      new NextRequest(`${ORIGIN}/api/account/delete`, {
        method: "POST",
        headers: { origin: ORIGIN, host: "localhost:3000", cookie: jar.header(), "content-type": "application/json" },
        body: JSON.stringify({ displayName: "WrongName" }),
      })
    );
    expect(wrongNameDel.status).toBe(400);
    expect(await wrongNameDel.json()).toMatchObject({ error: { code: "DISPLAY_NAME_MISMATCH" } });

    // Login older than 24 hours (createdAt aged, even if updatedAt/expiresAt were renewed) -> 403 RECENT_SIGN_IN_NEEDED
    await pgHandle.db.update(authSessions).set({
      createdAt: new Date(Date.now() - 25 * 3_600_000),
      updatedAt: new Date(),
      expiresAt: new Date(Date.now() + 29 * 86_400_000),
    });
    const staleLoginDel = await deleteAccountRoute(
      new NextRequest(`${ORIGIN}/api/account/delete`, {
        method: "POST",
        headers: { origin: ORIGIN, host: "localhost:3000", cookie: jar.header(), "content-type": "application/json" },
        body: JSON.stringify({ displayName: "deleteme_1" }),
      })
    );
    expect(staleLoginDel.status).toBe(403);
    expect(await staleLoginDel.json()).toMatchObject({ error: { code: "RECENT_SIGN_IN_NEEDED" } });

    // Restore fresh login time, then test REAL lock race during deletion:
    // Concurrent wallet write + match write + report write MUST NOT resurrect players/wallets/matches/reports!
    await pgHandle.db.update(authSessions).set({ createdAt: new Date() });
    const [delUser] = await pgHandle.db.select().from(authUsers).limit(1);
    const [delPlayer] = await pgHandle.db
      .select()
      .from(players)
      .where(eq(players.userId, delUser!.id));

    let releaseDelete!: () => void;
    let markDeleteLocked!: () => void;
    const deleteLocked = new Promise<void>((r) => {
      markDeleteLocked = r;
    });

    const deletePromise = deleteAccountInDb(
      pgHandle.db,
      { userId: delUser!.id, displayName: "deleteme_1" },
      {
        afterLockBeforeDelete: async () => {
          markDeleteLocked();
          await new Promise<void>((r) => {
            releaseDelete = r;
          });
        },
      }
    );
    await deleteLocked;

    const walletStore = createPgWalletStore({ db: pgHandle.db });
    const triviaStore = createPgTriviaStore({ db: pgHandle.db });
    const accountCtx = {
      kind: "account" as const,
      playerId: delPlayer!.id,
      userId: delUser!.id,
      playerTag: computePlayerTag(delPlayer!.id),
      setCookies: [] as const,
    };

    const racingWallet = expect(
      runWithResolvedPlayer(accountCtx, () =>
        walletStore.updateWallet(delPlayer!.id, (curr) => ({
          wallet: { ...curr!, shoozCoins: curr!.shoozCoins + 999 },
          value: true,
        }))
      )
    ).rejects.toMatchObject({ statusCode: 401, code: "SIGN_IN_AGAIN" });

    const racingMatch = expect(
      runWithResolvedPlayer(accountCtx, () =>
        triviaStore.withMatch(mJson.matchId, async (txStore) => {
          const m = await txStore.getMatch(mJson.matchId);
          if (m) await txStore.saveMatch({ ...m, baseScore: 777 });
        })
      )
    ).rejects.toMatchObject({ statusCode: 401, code: "SIGN_IN_AGAIN" });

    const racingReport = expect(
      runWithResolvedPlayer(accountCtx, () =>
        triviaStore.saveMissingAnswerReport({
          id: randomUUID(),
          matchId: mJson.matchId,
          promptId: p0.id,
          submittedAnswer: "Late report",
          note: "",
          createdAtIso: new Date().toISOString(),
        })
      )
    ).rejects.toMatchObject({ statusCode: 401, code: "SIGN_IN_AGAIN" });

    try {
      await vi.waitFor(
        async () => {
          const waiting = await pgHandle.db.execute(
            sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event IN ('advisory', 'transactionid', 'tuple') AND query NOT LIKE '%pg_advisory_lock(%'`
          );
          expect(waiting.rows[0]?.n).toBe(3);
        },
        { timeout: 2_000 }
      );
    } finally {
      releaseDelete();
    }

    await deletePromise;
    await racingWallet;
    await racingMatch;
    await racingReport;

    // Verify NOTHING of the deleted account remains anywhere in DB, while pick counts & bystander remain
    expect(await pgHandle.db.select().from(authUsers)).toHaveLength(0);
    expect(await pgHandle.db.select().from(authSessions)).toHaveLength(0);
    expect(await pgHandle.db.select().from(authAccounts)).toHaveLength(0);
    expect(await pgHandle.db.select().from(players).where(eq(players.id, delPlayer!.id))).toHaveLength(0);
    expect(await pgHandle.db.select().from(wallets).where(eq(wallets.playerId, delPlayer!.id))).toHaveLength(0);
    expect(await pgHandle.db.select().from(matches).where(eq(matches.playerId, delPlayer!.id))).toHaveLength(0);

    const remainingReports = await pgHandle.db.select().from(missingAnswerReports);
    expect(remainingReports).toHaveLength(1);
    expect(remainingReports[0]?.matchId).toBe(bystanderMatch.matchId);
    expect(await pgHandle.db.select().from(answerPickCounts)).toEqual(pickCountBefore);

    // No row in any table holds email or Google sub
    const allTablesDump = JSON.stringify([
      (await pgHandle.db.execute(sql`SELECT * FROM "user"`)).rows,
      (await pgHandle.db.execute(sql`SELECT * FROM "account"`)).rows,
      (await pgHandle.db.execute(sql`SELECT * FROM "session"`)).rows,
      (await pgHandle.db.execute(sql`SELECT * FROM "verification"`)).rows,
      (await pgHandle.db.execute(sql`SELECT * FROM players`)).rows,
      (await pgHandle.db.execute(sql`SELECT * FROM missing_answer_reports`)).rows,
    ]);
    expect(allTablesDump).not.toContain("del-full@example.test");
    expect(allTablesDump).not.toContain("sub-del-full");

    // Re-signing in with the same Google account starts at setup again!
    const jarRejoin = makeCookieJar();
    await signIn(jarRejoin, "sub-del-full", "del-full@example.test");
    const rejoinAcct = await getAccountRoute(
      new NextRequest(`${ORIGIN}/api/account`, { headers: { cookie: jarRejoin.header() } })
    );
    expect(await rejoinAcct.json()).toMatchObject({ signedIn: true, setupNeeded: true });
  });

  it("renews last_seen_at at most once per day on reads for guests and accounts, and cleans old guests in batches (S7)", async () => {
    // Set up guest + account
    const guestId = randomUUID();
    await devWalletRoute(
      new NextRequest(`${ORIGIN}/api/wallet/dev`, {
        method: "POST",
        headers: { origin: ORIGIN, host: "localhost:3000", "x-shooz-client-id": guestId, "content-type": "application/json" },
        body: JSON.stringify({ action: "add_coins" }),
      })
    );
    const jar = makeCookieJar();
    await signIn(jar, "sub-s7", "s7@example.test");
    await startAccountRoute(
      new NextRequest(`${ORIGIN}/api/account/start`, {
        method: "POST",
        headers: { origin: ORIGIN, host: "localhost:3000", cookie: jar.header(), "content-type": "application/json" },
        body: JSON.stringify({ choice: "fresh", displayName: "ActiveAcct1" }),
      })
    );
    const [acctPlayer] = await pgHandle.db
      .select()
      .from(players)
      .where(eq(players.displayName, "ActiveAcct1"));

    // 1. Backdate both by 2 hours (< 1 day) -> read does NOT write last_seen_at
    const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000);
    await pgHandle.db.update(players).set({ lastSeenAt: twoHoursAgo });

    await getWalletRoute(new NextRequest(`${ORIGIN}/api/wallet`, { headers: { "x-shooz-client-id": guestId } }));
    await getWalletRoute(new NextRequest(`${ORIGIN}/api/wallet`, { headers: { cookie: jar.header() } }));

    const [gAfter2h] = await pgHandle.db.select().from(players).where(eq(players.id, guestId));
    const [aAfter2h] = await pgHandle.db.select().from(players).where(eq(players.id, acctPlayer!.id));
    expect(gAfter2h!.lastSeenAt.getTime()).toBe(twoHoursAgo.getTime());
    expect(aAfter2h!.lastSeenAt.getTime()).toBe(twoHoursAgo.getTime());

    // 2. Backdate both by 25 hours (> 1 day) -> read renews last_seen_at once, second read does NOT write again
    const oldSeen = new Date(Date.now() - 25 * 3_600_000);
    await pgHandle.db.update(players).set({ lastSeenAt: oldSeen });

    await getWalletRoute(new NextRequest(`${ORIGIN}/api/wallet`, { headers: { "x-shooz-client-id": guestId } }));
    await getWalletRoute(new NextRequest(`${ORIGIN}/api/wallet`, { headers: { cookie: jar.header() } }));

    const [gRenewed] = await pgHandle.db.select().from(players).where(eq(players.id, guestId));
    const [aRenewed] = await pgHandle.db.select().from(players).where(eq(players.id, acctPlayer!.id));
    expect(gRenewed!.lastSeenAt.getTime()).toBeGreaterThan(oldSeen.getTime() + 20 * 3_600_000);
    expect(aRenewed!.lastSeenAt.getTime()).toBeGreaterThan(oldSeen.getTime() + 20 * 3_600_000);

    // Immediate second read does not bump last_seen_at again
    await getWalletRoute(new NextRequest(`${ORIGIN}/api/wallet`, { headers: { "x-shooz-client-id": guestId } }));
    await getWalletRoute(new NextRequest(`${ORIGIN}/api/wallet`, { headers: { cookie: jar.header() } }));
    const [gSecond] = await pgHandle.db.select().from(players).where(eq(players.id, guestId));
    const [aSecond] = await pgHandle.db.select().from(players).where(eq(players.id, acctPlayer!.id));
    expect(gSecond!.lastSeenAt.getTime()).toBe(gRenewed!.lastSeenAt.getTime());
    expect(aSecond!.lastSeenAt.getTime()).toBe(aRenewed!.lastSeenAt.getTime());

    // 3. cleanOldGuests: 5 old guests (401+ days), 1 recent guest (guestId), 1 old account (500 days ago)
    const veryOld = new Date(Date.now() - 450 * 86_400_000);
    await pgHandle.db
      .update(players)
      .set({ lastSeenAt: veryOld })
      .where(eq(players.id, acctPlayer!.id));

    const staleGuests = Array.from({ length: 5 }, () => randomUUID());
    for (const staleId of staleGuests) {
      await pgHandle.db.insert(players).values({ id: staleId, lastSeenAt: veryOld });
    }

    // Dry run by default deletes 0 rows
    const dryRun = await cleanOldGuests({ db: pgHandle.db, batchSize: 2 });
    expect(dryRun.apply).toBe(false);
    expect(dryRun.matchedCount).toBe(5);
    expect(dryRun.deletedCount).toBe(0);
    expect(await pgHandle.db.select().from(players)).toHaveLength(7);

    // --apply deletes all 5 old guests in batches of 2, keeping recent guest AND 450-day-old account!
    const applied = await cleanOldGuests({ db: pgHandle.db, apply: true, batchSize: 2 });
    expect(applied.apply).toBe(true);
    expect(applied.deletedCount).toBe(5);
    expect(applied.batches).toBeGreaterThanOrEqual(3);

    const remaining = await pgHandle.db.select().from(players);
    expect(remaining.map((p) => p.id).sort()).toEqual([acctPlayer!.id, guestId].sort());
  });
});
