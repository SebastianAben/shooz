// @vitest-environment node
import { randomUUID } from "node:crypto";
import { and, eq, isNotNull } from "drizzle-orm";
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
import { GET as getProfileRoute } from "@/app/api/account/profile/route";
import { POST as startAccountRoute } from "@/app/api/account/start/route";
import {
  GET as authGetRoute,
  POST as authPostRoute,
} from "@/app/api/auth/[...all]/route";
import { POST as createMatchRoute } from "@/app/api/matches/route";
import { GET as getMatchRoute } from "@/app/api/matches/[matchId]/route";
import { POST as advanceMatchRoute } from "@/app/api/matches/[matchId]/advance/route";
import { POST as answerMatchRoute } from "@/app/api/matches/[matchId]/answer/route";
import { POST as completeMatchRoute } from "@/app/api/matches/[matchId]/complete/route";
import { POST as hintMatchRoute } from "@/app/api/matches/[matchId]/hint/route";
import { POST as resumeMatchRoute } from "@/app/api/matches/[matchId]/resume/route";
import { POST as createReportRoute } from "@/app/api/reports/route";
import { GET as getWalletRoute } from "@/app/api/wallet/route";
import { MATCH_CONFIG } from "@/contracts/game";
import type { RankedDivision } from "@/contracts/leaderboard";
import { RANKED_RULES, type RankedStatus } from "@/contracts/ranked";
import {
  authUsers,
  closeDb,
  matches,
  players,
  rankedPlayers,
  type NewMatchRow,
} from "@/db";
import {
  computeWeeklyScore,
  getNextDivision,
  getNextRating,
  getRankedWeek,
} from "@/engine/ranked/ladder";
import { resetAuthForTesting } from "@/server/auth";
import { PLAYER_TAG_HEADER, runWithResolvedPlayer } from "@/server/identity";
import {
  createPgTriviaStore,
  createServerTriviaService,
  loadCuratedDataset,
  setServerTriviaServiceForTesting,
  type LoadedTriviaDataset,
  type ServerTriviaService,
} from "@/server/trivia";
import {
  createPgWalletStore,
  createWalletService,
  setServerWalletServiceForTesting,
  type WalletService,
} from "@/server/wallet";
import {
  acquireTestPgDatabase,
  type TestPgHandle,
} from "../helpers/pgTestDb";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() ?? "";
const describePg = TEST_DATABASE_URL ? describe : describe.skip;

const ORIGIN = "http://localhost:3000";
const AUTH_SECRET = "test-only-better-auth-secret-32-chars-minimum-pb11";
const GOOGLE_CLIENT_ID = "fake-google-client-id-pb11";
const GOOGLE_CLIENT_SECRET = "fake-google-client-secret-pb11";

interface FakeGoogleClaims {
  readonly iss: string;
  readonly aud: string;
  readonly sub: string;
  readonly email: string;
  readonly email_verified: boolean;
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
  };
}

type CookieJar = ReturnType<typeof makeCookieJar>;

describePg("PB11: Server-authoritative Ranked (PostgreSQL)", () => {
  let pgHandle: TestPgHandle;
  let realFetch: typeof fetch;
  let activeGoogleClaims: FakeGoogleClaims;
  let clockMs = Date.parse("2026-12-29T10:00:00.000Z"); // Tuesday of 2026-W53
  let dataset: LoadedTriviaDataset;
  let walletService: WalletService;
  let triviaService: ServerTriviaService;

  function stubAuthEnv(): void {
    vi.stubEnv("DATABASE_URL", TEST_DATABASE_URL);
    vi.stubEnv("BETTER_AUTH_SECRET", AUTH_SECRET);
    vi.stubEnv("BETTER_AUTH_URL", ORIGIN);
    vi.stubEnv("GOOGLE_CLIENT_ID", GOOGLE_CLIENT_ID);
    vi.stubEnv("GOOGLE_CLIENT_SECRET", GOOGLE_CLIENT_SECRET);
  }

  function installFakeGoogleFetch(): void {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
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
      throw new Error(`Blocked unexpected network call: ${url}`);
    }) as typeof fetch;
  }

  async function signIn(jar: CookieJar, sub: string, email: string): Promise<void> {
    activeGoogleClaims = {
      iss: "https://accounts.google.com",
      aud: GOOGLE_CLIENT_ID,
      sub,
      email,
      email_verified: true,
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

  async function createSignedInAccount(name: string): Promise<{
    readonly jar: CookieJar;
    readonly playerId: string;
    readonly userId: string;
    readonly playerTag: string;
  }> {
    const jar = makeCookieJar();
    const sub = `sub-${randomUUID()}`;
    await signIn(jar, sub, `${name.toLowerCase()}-${sub}@example.test`);
    const startRes = await startAccountRoute(
      new NextRequest(`${ORIGIN}/api/account/start`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          host: "localhost:3000",
          "content-type": "application/json",
          cookie: jar.header(),
        },
        body: JSON.stringify({ choice: "fresh", displayName: name }),
      })
    );
    expect(startRes.status).toBe(200);
    const playerTag = startRes.headers.get(PLAYER_TAG_HEADER)!;
    const [playerRow] = await pgHandle.db
      .select({ id: players.id, userId: players.userId })
      .from(players)
      .where(eq(players.displayName, name))
      .limit(1);
    return {
      jar,
      playerId: playerRow!.id,
      userId: playerRow!.userId!,
      playerTag,
    };
  }

  async function authedHeaders(jar: CookieJar, extra?: Record<string, string>) {
    return {
      origin: ORIGIN,
      host: "localhost:3000",
      "content-type": "application/json",
      cookie: jar.header(),
      ...extra,
    };
  }

  async function playFullRankedMatch(
    jar: CookieJar,
    tierChoice: "half_field" | "tap_in" | "miss" = "tap_in",
    options: {
      readonly theme?: "matchday" | "christmas";
      readonly packId?: string;
      readonly equippedSkinId?: string | null;
    } = {}
  ) {
    const createRes = await createMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches`, {
        method: "POST",
        headers: await authedHeaders(jar),
        body: JSON.stringify({
          mode: "ranked",
          theme: options.theme ?? "matchday",
          packId: options.packId,
          equippedSkinId: options.equippedSkinId ?? null,
        }),
      })
    );
    expect(createRes.status).toBe(201);
    const created = await createRes.json();
    expect(created.prompts).toHaveLength(1);
    expect(created.totalPrompts).toBe(7);

    const promptIds: string[] = [created.prompts[0].id];
    let currentPromptId: string = created.prompts[0].id;
    let previewEndsAtIso: string = created.previewEndsAtIso;

    for (let i = 0; i < 7; i += 1) {
      clockMs = Date.parse(previewEndsAtIso);
      const serverPrompt = dataset.prompts.find((p) => p.id === currentPromptId)!;
      const rawInput =
        tierChoice === "miss"
          ? "definitely wrong answer"
          : (serverPrompt.answers.find((a) => a.rarityTier === tierChoice) ??
              serverPrompt.answers[0]!)!.canonicalName;

      const ansRes = await answerMatchRoute(
        new NextRequest(`${ORIGIN}/api/matches/${created.matchId}/answer`, {
          method: "POST",
          headers: await authedHeaders(jar),
          body: JSON.stringify({ promptId: currentPromptId, rawInput }),
        }),
        { params: Promise.resolve({ matchId: created.matchId }) }
      );
      expect(ansRes.status).toBe(200);

      if (i < 6) {
        const advRes = await advanceMatchRoute(
          new NextRequest(`${ORIGIN}/api/matches/${created.matchId}/advance`, {
            method: "POST",
            headers: await authedHeaders(jar),
            body: JSON.stringify({ fromPromptIndex: i }),
          }),
          { params: Promise.resolve({ matchId: created.matchId }) }
        );
        expect(advRes.status).toBe(200);
        const adv = await advRes.json();
        currentPromptId = adv.prompt.id;
        previewEndsAtIso = adv.previewEndsAtIso;
        promptIds.push(currentPromptId);
      }
    }

    const completeRes = await completeMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches/${created.matchId}/complete`, {
        method: "POST",
        headers: await authedHeaders(jar),
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ matchId: created.matchId }) }
    );
    expect(completeRes.status).toBe(200);
    const completed = await completeRes.json();
    return { matchId: created.matchId as string, promptIds, completed };
  }

  beforeAll(async () => {
    realFetch = globalThis.fetch;
    pgHandle = await acquireTestPgDatabase(TEST_DATABASE_URL);
  });

  beforeEach(async () => {
    clockMs = Date.parse("2026-12-29T10:00:00.000Z");
    await pgHandle.truncateAll();
    resetAuthForTesting();
    await closeDb();
    stubAuthEnv();
    installFakeGoogleFetch();

    dataset = loadCuratedDataset();
    const walletStore = createPgWalletStore({ db: pgHandle.db });
    walletService = createWalletService({ store: walletStore });
    const triviaStore = createPgTriviaStore({ db: pgHandle.db });
    triviaService = createServerTriviaService({
      dataset,
      store: triviaStore,
      wallet: walletService,
      now: () => clockMs,
    });
    setServerWalletServiceForTesting(walletService);
    setServerTriviaServiceForTesting(triviaService);
  });

  afterEach(async () => {
    globalThis.fetch = realFetch;
    setServerTriviaServiceForTesting(undefined);
    setServerWalletServiceForTesting(undefined);
    resetAuthForTesting();
    vi.unstubAllEnvs();
    await closeDb();
  });

  afterAll(async () => {
    await pgHandle.close();
  });

  it("gives Mythic skin 0 advantage in Ranked (700 + 0, no extra time, no hint, no coin bonus) and enforces 1,500/1,501 ms", async () => {
    const account = await createSignedInAccount("MythicTest");
    // Unlock Mythic skin in wallet
    await walletService.runDevAction(account.playerId, "unlock_all");
    await walletService.equipSkin(
      account.playerId,
      "fixture-skin-mascot-crossover"
    );

    const createRes = await createMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches`, {
        method: "POST",
        headers: await authedHeaders(account.jar),
        body: JSON.stringify({
          mode: "ranked",
          equippedSkinId: "fixture-skin-mascot-crossover",
        }),
      })
    );
    expect(createRes.status).toBe(201);
    const created = await createRes.json();
    expect(created.answerDurationMs).toBe(MATCH_CONFIG.answerDurationMs);
    expect(created.skinBonusActive).toBe(false);

    // Hint is null in Ranked
    clockMs = Date.parse(created.previewEndsAtIso);
    const hintRes = await hintMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches/${created.matchId}/hint`, {
        method: "POST",
        headers: await authedHeaders(account.jar),
        body: JSON.stringify({ promptId: created.prompts[0].id }),
      }),
      { params: Promise.resolve({ matchId: created.matchId }) }
    );
    expect(hintRes.status).toBe(200);
    expect(await hintRes.json()).toEqual({ hint: null });

    // Answer prompt 0 at exactly +1,500 ms past deadline -> counts (100 + 0)
    const p0 = dataset.prompts.find((p) => p.id === created.prompts[0].id)!;
    const hf0 = p0.answers.find((a) => a.rarityTier === "half_field")!;
    clockMs =
      Date.parse(created.answerDeadlineIso) + MATCH_CONFIG.serverLatencyToleranceMs;
    const ev0 = await (
      await answerMatchRoute(
        new NextRequest(`${ORIGIN}/api/matches/${created.matchId}/answer`, {
          method: "POST",
          headers: await authedHeaders(account.jar),
          body: JSON.stringify({
            promptId: p0.id,
            rawInput: hf0.canonicalName,
          }),
        }),
        { params: Promise.resolve({ matchId: created.matchId }) }
      )
    ).json();
    expect(ev0).toMatchObject({
      isCorrect: true,
      basePoints: 100,
      skinBonusPoints: 0,
      totalPoints: 100,
      timedOut: false,
    });

    // Prompt 1 at +1,501 ms past deadline -> forced miss!
    const adv1 = await (
      await advanceMatchRoute(
        new NextRequest(`${ORIGIN}/api/matches/${created.matchId}/advance`, {
          method: "POST",
          headers: await authedHeaders(account.jar),
          body: JSON.stringify({ fromPromptIndex: 0 }),
        }),
        { params: Promise.resolve({ matchId: created.matchId }) }
      )
    ).json();
    const p1 = dataset.prompts.find((p) => p.id === adv1.prompt.id)!;
    clockMs =
      Date.parse(adv1.answerDeadlineIso) + MATCH_CONFIG.serverLatencyToleranceMs + 1;
    const ev1 = await (
      await answerMatchRoute(
        new NextRequest(`${ORIGIN}/api/matches/${created.matchId}/answer`, {
          method: "POST",
          headers: await authedHeaders(account.jar),
          body: JSON.stringify({
            promptId: p1.id,
            rawInput: p1.answers[0]!.canonicalName,
          }),
        }),
        { params: Promise.resolve({ matchId: created.matchId }) }
      )
    ).json();
    expect(ev1).toMatchObject({ isCorrect: false, timedOut: true, basePoints: 0 });

    // Forfeit remaining, then play a full 700-point perfect match -> 700 + 0, coins = 20 + 70 = 90 (0 skin bonus)
    await completeMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches/${created.matchId}/complete`, {
        method: "POST",
        headers: await authedHeaders(account.jar),
        body: JSON.stringify({ forfeit: true }),
      }),
      { params: Promise.resolve({ matchId: created.matchId }) }
    );

    const perfect = await playFullRankedMatch(account.jar, "half_field", {
      equippedSkinId: "fixture-skin-mascot-crossover",
    });
    expect(perfect.completed.summary).toMatchObject({
      baseScore: 700,
      skinBonusScore: 0,
      totalScore: 700,
      skinBonusActive: false,
      shoozCoinsEarned: 90,
    });
    expect(perfect.completed.summary.shoozCoinsSkinBonus).toBeUndefined();
  });

  it("never leaks unseen Ranked prompt texts or ids in any response, omits them from rareExamples, and enforces 403 for other players", async () => {
    const alice = await createSignedInAccount("AliceRanked");
    const bob = await createSignedInAccount("BobRanked");

    const createRes = await createMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches`, {
        method: "POST",
        headers: await authedHeaders(alice.jar),
        body: JSON.stringify({ mode: "ranked" }),
      })
    );
    expect(createRes.status).toBe(201);
    const created = await createRes.json();

    // Inspect DB directly ONLY in test to know the real 7 promptIds
    const [dbRow] = await pgHandle.db
      .select()
      .from(matches)
      .where(eq(matches.id, created.matchId))
      .limit(1);
    const allPrompts = dbRow!.state.promptIds.map(
      (id) => dataset.prompts.find((p) => p.id === id)!
    );
    expect(allPrompts).toHaveLength(7);

    const checkNoLeak = (payload: unknown, unseenFrom: number, label: string) => {
      const json = JSON.stringify(payload);
      for (const p of allPrompts.slice(unseenFrom)) {
        expect(json, `${label} leaked id ${p.id}`).not.toContain(p.id);
        expect(json, `${label} leaked text of ${p.id}`).not.toContain(p.promptText);
      }
    };

    checkNoLeak(created, 1, "create");

    // Another player (Bob) gets 403 on every endpoint
    for (const res of [
      await getMatchRoute(
        new NextRequest(`${ORIGIN}/api/matches/${created.matchId}`, {
          headers: await authedHeaders(bob.jar),
        }),
        { params: Promise.resolve({ matchId: created.matchId }) }
      ),
      await resumeMatchRoute(
        new NextRequest(`${ORIGIN}/api/matches/${created.matchId}/resume`, {
          method: "POST",
          headers: await authedHeaders(bob.jar),
        }),
        { params: Promise.resolve({ matchId: created.matchId }) }
      ),
      await advanceMatchRoute(
        new NextRequest(`${ORIGIN}/api/matches/${created.matchId}/advance`, {
          method: "POST",
          headers: await authedHeaders(bob.jar),
        }),
        { params: Promise.resolve({ matchId: created.matchId }) }
      ),
      await answerMatchRoute(
        new NextRequest(`${ORIGIN}/api/matches/${created.matchId}/answer`, {
          method: "POST",
          headers: await authedHeaders(bob.jar),
          body: JSON.stringify({ promptId: allPrompts[0]!.id, rawInput: "Messi" }),
        }),
        { params: Promise.resolve({ matchId: created.matchId }) }
      ),
      await completeMatchRoute(
        new NextRequest(`${ORIGIN}/api/matches/${created.matchId}/complete`, {
          method: "POST",
          headers: await authedHeaders(bob.jar),
          body: JSON.stringify({ forfeit: true }),
        }),
        { params: Promise.resolve({ matchId: created.matchId }) }
      ),
    ]) {
      expect(res.status).toBe(403);
      checkNoLeak(await res.json(), 1, "bob403");
    }

    // Resume works for Alice and does not leak 1..6
    const resumeRes = await resumeMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches/${created.matchId}/resume`, {
        method: "POST",
        headers: await authedHeaders(alice.jar),
      }),
      { params: Promise.resolve({ matchId: created.matchId }) }
    );
    expect(resumeRes.status).toBe(200);
    checkNoLeak(await resumeRes.json(), 1, "resume@0");

    // Forfeit at index 0 -> prompts 1..6 never leaked, rareExamples only has prompt 0
    const forfeitRes = await completeMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches/${created.matchId}/complete`, {
        method: "POST",
        headers: await authedHeaders(alice.jar),
        body: JSON.stringify({ forfeit: true }),
      }),
      { params: Promise.resolve({ matchId: created.matchId }) }
    );
    expect(forfeitRes.status).toBe(200);
    const forfeited = await forfeitRes.json();
    checkNoLeak(forfeited, 1, "forfeit@0");
    expect(Object.keys(forfeited.rareExamples)).toEqual([allPrompts[0]!.id]);
    for (let i = 1; i < 7; i += 1) {
      expect(forfeited.summary.results[i].promptId).toBe(`unseen-${i}`);
    }

    // Shown prompt report works; unseen prompt report fails
    const okReport = await createReportRoute(
      new NextRequest(`${ORIGIN}/api/reports`, {
        method: "POST",
        headers: await authedHeaders(alice.jar),
        body: JSON.stringify({
          matchId: created.matchId,
          promptId: allPrompts[0]!.id,
          answer: "Valid Player",
          note: "",
        }),
      })
    );
    expect(okReport.status).toBe(201);

    const badReport = await createReportRoute(
      new NextRequest(`${ORIGIN}/api/reports`, {
        method: "POST",
        headers: await authedHeaders(alice.jar),
        body: JSON.stringify({
          matchId: created.matchId,
          promptId: allPrompts[1]!.id,
          answer: "Probe",
          note: "",
        }),
      })
    );
    expect(badReport.status).toBe(400);
  });

  it("refuses guests and anonymous callers (403), handles GET /api/ranked states, and apiRankedRepository", async () => {
    const { GET: getRankedRoute } = await import("@/app/api/ranked/route");
    const { createApiRankedRepository } = await import(
      "@/repositories/api/apiRankedRepository"
    );

    const guestId = randomUUID();

    // Guest GET /api/ranked -> { open: false, reason: "sign_in" }
    const guestStatus = await getRankedRoute(
      new NextRequest(`${ORIGIN}/api/ranked`, {
        headers: { "x-shooz-client-id": guestId },
      })
    );
    expect(guestStatus.status).toBe(200);
    expect(await guestStatus.json()).toEqual({ open: false, reason: "sign_in" });

    // Guest POST /api/matches ranked -> 403 RANKED_ACCOUNT_NEEDED
    const guestStart = await createMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          host: "localhost:3000",
          "content-type": "application/json",
          "x-shooz-client-id": guestId,
        },
        body: JSON.stringify({ mode: "ranked" }),
      })
    );
    expect(guestStart.status).toBe(403);
    expect(await guestStart.json()).toMatchObject({
      error: { code: "RANKED_ACCOUNT_NEEDED" },
    });

    // Anonymous POST /api/matches ranked -> 403 RANKED_ACCOUNT_NEEDED
    const anonStart = await createMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          host: "localhost:3000",
          "content-type": "application/json",
        },
        body: JSON.stringify({ mode: "ranked" }),
      })
    );
    expect(anonStart.status).toBe(403);
    expect(await anonStart.json()).toMatchObject({
      error: { code: "RANKED_ACCOUNT_NEEDED" },
    });

    // Signed-in user before choosing bring/fresh -> GET /api/ranked returns account_setup
    const setupJar = makeCookieJar();
    await signIn(setupJar, `sub-${randomUUID()}`, "setup@example.test");
    const setupStatus = await getRankedRoute(
      new NextRequest(`${ORIGIN}/api/ranked`, {
        headers: { cookie: setupJar.header() },
      })
    );
    expect(setupStatus.status).toBe(200);
    expect(await setupStatus.json()).toEqual({
      open: false,
      reason: "account_setup",
    });

    // Signed-in account via createApiRankedRepository
    const acc = await createSignedInAccount("StatusCheck");
    const rankedRepo = createApiRankedRepository({
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const headers = new Headers(init?.headers);
        headers.set("cookie", acc.jar.header());
        return getRankedRoute(
          new NextRequest(`${ORIGIN}${url}`, { method: "GET", headers })
        );
      }) as typeof fetch,
    });
    const openStatus = await rankedRepo.getStatus();
    expect(openStatus).toEqual({
      open: true,
      weekId: getRankedWeek(clockMs).weekId,
      weekEndsAtIso: new Date(getRankedWeek(clockMs).endsAtMs).toISOString(),
      rating: 0,
      division: "sunday_league",
      bestDivision: "sunday_league",
      matchesUsed: 0,
      matchesLeft: 15,
      weeklyScore: 0,
      countedScores: [],
      openMatchId: null,
      news: null,
    });
  });

  it("enforces 15 matches/week with zero repeats across all 15 matches, refuses 16th, and blocks 5 parallel starts", async () => {
    const { GET: getRankedRoute } = await import("@/app/api/ranked/route");
    const acc = await createSignedInAccount("Grinder15");
    const todayDailyIds = new Set(
      triviaService.getDailyPack("2026-12-29").map((p) => p.id)
    );

    // Pre-existing legacy pre-PB11 Ranked row (ranked_week = NULL) must NEVER count!
    await pgHandle.db.insert(matches).values({
      id: "legacy-ranked-row",
      playerId: acc.playerId,
      mode: "ranked",
      dailyDateUtc: null,
      startedAt: new Date(clockMs - 10_000),
      lastActivityAt: new Date(clockMs - 10_000),
      completedAt: new Date(clockMs - 5_000),
      baseScore: 700,
      totalScore: 700,
      leftEarly: false,
      coinsPending: false,
      allPromptsAnswered: true,
      rankedWeek: null,
      state: {
        matchId: "legacy-ranked-row",
        clientId: null,
        mode: "ranked",
        theme: "matchday",
        equippedSkinId: null,
        skinBonusActive: false,
        promptIds: [],
        currentPromptIndex: 6,
        promptStartedAtMs: clockMs - 10_000,
        previewEndsAtMs: clockMs - 7_000,
        answerDeadlineMs: clockMs - 5_000,
        answerDurationMs: 25_000,
        hintUsed: false,
        rarityUpgradeUsed: false,
        animationSelector: { lastVariant: null, lastAnimationByOutcome: {} },
        results: [],
        baseScore: 700,
        skinBonusScore: 0,
        totalScore: 700,
        dailyDateUtc: null,
        startedAtIso: new Date(clockMs - 10_000).toISOString(),
        completedAtIso: new Date(clockMs - 5_000).toISOString(),
        summary: null,
      },
    } as unknown as NewMatchRow);

    // Profile ranked must STILL be null despite the legacy row
    const profBefore = await (
      await getProfileRoute(
        new NextRequest(`${ORIGIN}/api/account/profile`, {
          headers: { cookie: acc.jar.header() },
        })
      )
    ).json();
    expect(profBefore.ranked).toBeNull();

    // Play 14 full Ranked matches (alternating christmas theme & packId to verify zero influence)
    const allSeenThisWeek: string[] = [];
    const scores: number[] = [];
    let expectedRating = 0;
    let expectedDivision: RankedDivision = "sunday_league";

    for (let m = 0; m < 14; m += 1) {
      const tier = m % 3 === 0 ? "half_field" : "tap_in";
      const matchScore = tier === "half_field" ? 700 : 70;
      const { promptIds, completed } = await playFullRankedMatch(acc.jar, tier, {
        theme: m % 2 === 0 ? "christmas" : "matchday",
        packId: m % 2 === 0 ? "christmas-special" : undefined,
      });

      for (const pid of promptIds) {
        expect(todayDailyIds.has(pid)).toBe(false);
        allSeenThisWeek.push(pid);
      }

      const prevWeekly = computeWeeklyScore(scores).weeklyScore;
      scores.push(matchScore);
      const nextWeekly = computeWeeklyScore(scores).weeklyScore;
      const nextRating = getNextRating(expectedRating, matchScore);
      const nextDiv = getNextDivision(expectedDivision, nextRating);

      expect(completed.summary.ranked).toEqual({
        weekId: getRankedWeek(clockMs).weekId,
        ratingBefore: expectedRating,
        ratingAfter: nextRating,
        divisionBefore: expectedDivision,
        divisionAfter: nextDiv,
        weeklyScoreBefore: prevWeekly,
        weeklyScoreAfter: nextWeekly,
        matchesLeft: 15 - (m + 1),
      });

      expectedRating = nextRating;
      expectedDivision = nextDiv;
      clockMs += 1_000;
    }

    // 5 parallel starts when 14 matches exist -> EXACTLY ONE succeeds (15th match), 4 get 409!
    const parallelStarts = await Promise.all(
      Array.from({ length: 5 }, () =>
        createMatchRoute(
          new NextRequest(`${ORIGIN}/api/matches`, {
            method: "POST",
            headers: {
              origin: ORIGIN,
              host: "localhost:3000",
              "content-type": "application/json",
              cookie: acc.jar.header(),
            },
            body: JSON.stringify({ mode: "ranked" }),
          })
        )
      )
    );
    const created15 = parallelStarts.filter((r) => r.status === 201);
    const rejected15 = parallelStarts.filter((r) => r.status === 409);
    expect(created15).toHaveLength(1);
    expect(rejected15).toHaveLength(4);

    const match15 = await created15[0]!.json();
    // Open match -> another start returns 409 RANKED_IN_PROGRESS with matchId
    const dupOpen = await createMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches`, {
        method: "POST",
        headers: await authedHeaders(acc.jar),
        body: JSON.stringify({ mode: "ranked" }),
      })
    );
    expect(dupOpen.status).toBe(409);
    expect(await dupOpen.json()).toMatchObject({
      error: { code: "RANKED_IN_PROGRESS", details: { matchId: match15.matchId } },
    });

    // Finish the 15th match by playing all 7 questions
    let curId = match15.prompts[0].id;
    let prevEnds = match15.previewEndsAtIso;
    allSeenThisWeek.push(curId);
    for (let i = 0; i < 7; i += 1) {
      clockMs = Date.parse(prevEnds);
      const sp = dataset.prompts.find((p) => p.id === curId)!;
      await answerMatchRoute(
        new NextRequest(`${ORIGIN}/api/matches/${match15.matchId}/answer`, {
          method: "POST",
          headers: await authedHeaders(acc.jar),
          body: JSON.stringify({
            promptId: curId,
            rawInput: sp.answers[0]!.canonicalName,
          }),
        }),
        { params: Promise.resolve({ matchId: match15.matchId }) }
      );
      if (i < 6) {
        const adv = await (
          await advanceMatchRoute(
            new NextRequest(`${ORIGIN}/api/matches/${match15.matchId}/advance`, {
              method: "POST",
              headers: await authedHeaders(acc.jar),
              body: JSON.stringify({ fromPromptIndex: i }),
            }),
            { params: Promise.resolve({ matchId: match15.matchId }) }
          )
        ).json();
        curId = adv.prompt.id;
        prevEnds = adv.previewEndsAtIso;
        allSeenThisWeek.push(curId);
      }
    }
    await completeMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches/${match15.matchId}/complete`, {
        method: "POST",
        headers: await authedHeaders(acc.jar),
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ matchId: match15.matchId }) }
    );

    // Zero repeats across all 15 matches (105 distinct prompts!)
    expect(allSeenThisWeek).toHaveLength(105);
    expect(new Set(allSeenThisWeek).size).toBe(105);

    // 16th match refused with 409 RANKED_LIMIT_REACHED
    const sixteenth = await createMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches`, {
        method: "POST",
        headers: await authedHeaders(acc.jar),
        body: JSON.stringify({ mode: "ranked" }),
      })
    );
    expect(sixteenth.status).toBe(409);
    expect(await sixteenth.json()).toMatchObject({
      error: { code: "RANKED_LIMIT_REACHED" },
    });

    // GET /api/ranked shows 15 used, 0 left, top-5 weekly score
    const statusAfter = (await (
      await getRankedRoute(
        new NextRequest(`${ORIGIN}/api/ranked`, {
          headers: { cookie: acc.jar.header() },
        })
      )
    ).json()) as RankedStatus;
    expect(statusAfter.open).toBe(true);
    if (statusAfter.open) {
      expect(statusAfter.matchesUsed).toBe(15);
      expect(statusAfter.matchesLeft).toBe(0);
      expect(statusAfter.countedScores).toHaveLength(5);
      expect(statusAfter.openMatchId).toBeNull();
    }

    // AccountProfile.ranked reflects rating, division, bestDivision, matchesPlayed = 15
    const profAfter = await (
      await getProfileRoute(
        new NextRequest(`${ORIGIN}/api/account/profile`, {
          headers: { cookie: acc.jar.header() },
        })
      )
    ).json();
    expect(profAfter.ranked).toMatchObject({
      matchesPlayed: 15,
    });
    expect(profAfter.ranked.rating).toBeGreaterThan(0);
  });

  it("ignores packId and Christmas theme in Ranked prompt selection", async () => {
    const acc = await createSignedInAccount("NoThemeBias");
    const festiveIds = new Set(
      dataset.prompts
        .filter(
          (p) =>
            p.festivePool === true ||
            p.category === "christmas_special" ||
            p.packId.toLowerCase().includes("christmas")
        )
        .map((p) => p.id)
    );

    // Use a deterministic RNG so same calls with vs without christmas/packId pick identical prompts!
    const accA = await createSignedInAccount("DetermA");
    const accB = await createSignedInAccount("DetermB");
    const fixedService = createServerTriviaService({
      dataset,
      store: createPgTriviaStore({ db: pgHandle.db }),
      wallet: walletService,
      now: () => clockMs,
      rng: () => 0.42,
    });
    setServerTriviaServiceForTesting(fixedService);

    const mA = await playFullRankedMatch(accA.jar, "tap_in", {
      theme: "matchday",
      packId: undefined,
    });
    const mB = await playFullRankedMatch(accB.jar, "tap_in", {
      theme: "christmas",
      packId: "christmas-special",
    });
    expect(mB.promptIds).toEqual(mA.promptIds);
    // And certainly doesn't force 7/7 christmas prompts like G4 used to
    expect(mB.promptIds.filter((id) => festiveIds.has(id)).length).toBeLessThan(7);
    expect(acc.playerId).toBeTruthy();
  });

  it("finishes exactly once under 5 parallel complete requests and counts Sunday 23:59 UTC in Sunday's week", async () => {
    const { GET: getRankedRoute } = await import("@/app/api/ranked/route");
    const acc = await createSignedInAccount("SundayPlayer");
    // Sunday 2026-12-27 23:59:00 UTC = end of 2026-W52
    clockMs = Date.parse("2026-12-27T23:59:00.000Z");
    const sundayWeek = getRankedWeek(clockMs).weekId;

    const createRes = await createMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches`, {
        method: "POST",
        headers: await authedHeaders(acc.jar),
        body: JSON.stringify({ mode: "ranked" }),
      })
    );
    expect(createRes.status).toBe(201);
    const created = await createRes.json();

    // Advance clock past Monday 00:00 UTC into 2026-W53 while finishing
    clockMs = Date.parse("2026-12-28T00:05:00.000Z");
    const mondayWeek = getRankedWeek(clockMs).weekId;
    expect(mondayWeek).not.toBe(sundayWeek);

    const p0 = dataset.prompts.find((p) => p.id === created.prompts[0].id)!;
    const hf = p0.answers.find((a) => a.rarityTier === "half_field")!;
    // Answer prompt 0 (still within 2h? wait: 25s expired at 23:59:28, so test answering at 23:59:05 first!)
    clockMs = Date.parse("2026-12-27T23:59:05.000Z");
    await answerMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches/${created.matchId}/answer`, {
        method: "POST",
        headers: await authedHeaders(acc.jar),
        body: JSON.stringify({ promptId: p0.id, rawInput: hf.canonicalName }),
      }),
      { params: Promise.resolve({ matchId: created.matchId }) }
    );

    // Now move into Monday 00:05 UTC and fire 5 parallel forfeit/complete requests!
    clockMs = Date.parse("2026-12-28T00:05:00.000Z");
    const parallelCompletes = await Promise.all(
      Array.from({ length: 5 }, () =>
        completeMatchRoute(
          new NextRequest(`${ORIGIN}/api/matches/${created.matchId}/complete`, {
            method: "POST",
            headers: {
              origin: ORIGIN,
              host: "localhost:3000",
              "content-type": "application/json",
              cookie: acc.jar.header(),
            },
            body: JSON.stringify({ forfeit: true }),
          }),
          { params: Promise.resolve({ matchId: created.matchId }) }
        )
      )
    );
    expect(parallelCompletes.every((r) => r.status === 200)).toBe(true);
    const bodies = await Promise.all(parallelCompletes.map((r) => r.json()));
    const expectedRatingAfter = getNextRating(0, 100);
    for (const body of bodies) {
      expect(body.summary.ranked).toMatchObject({
        weekId: sundayWeek,
        ratingBefore: 0,
        ratingAfter: expectedRatingAfter,
        weeklyScoreBefore: 0,
        weeklyScoreAfter: 100,
        matchesLeft: 14,
      });
    }

    // DB rating changed ONCE, coins credited ONCE (floor(100/10) = 10 -> 310)
    const [rp] = await pgHandle.db
      .select()
      .from(rankedPlayers)
      .where(eq(rankedPlayers.playerId, acc.playerId));
    expect(rp!.rating).toBe(expectedRatingAfter);
    const walletRes = await (
      await getWalletRoute(
        new NextRequest(`${ORIGIN}/api/wallet`, {
          headers: { cookie: acc.jar.header() },
        })
      )
    ).json();
    expect(walletRes.wallet.shoozCoins).toBe(310);

    // Monday's new week has 0 matches used and keeps the rating!
    const mondayStatus = (await (
      await getRankedRoute(
        new NextRequest(`${ORIGIN}/api/ranked`, {
          headers: { cookie: acc.jar.header() },
        })
      )
    ).json()) as RankedStatus;
    expect(mondayStatus).toMatchObject({
      open: true,
      weekId: mondayWeek,
      rating: expectedRatingAfter,
      matchesUsed: 0,
      matchesLeft: 15,
      weeklyScore: 0,
    });
  });

  it("keeps Ranked matches during abandoned cleanup, closes overdue matches lazily and via batch job, and cascades on delete", async () => {
    const { GET: getRankedRoute } = await import("@/app/api/ranked/route");
    const { closeOverdueRankedMatches } = await import("@/server/trivia");

    const acc1 = await createSignedInAccount("OverdueLazy");
    const acc2 = await createSignedInAccount("OverdueBatch");

    // Start Ranked matches for both accounts and answer Q1 (100 pts) on each
    const startAndScoreOne = async (jar: CookieJar) => {
      const created = await (
        await createMatchRoute(
          new NextRequest(`${ORIGIN}/api/matches`, {
            method: "POST",
            headers: await authedHeaders(jar),
            body: JSON.stringify({ mode: "ranked" }),
          })
        )
      ).json();
      clockMs = Date.parse(created.previewEndsAtIso);
      const p0 = dataset.prompts.find((p) => p.id === created.prompts[0].id)!;
      const hf = p0.answers.find((a) => a.rarityTier === "half_field")!;
      await answerMatchRoute(
        new NextRequest(`${ORIGIN}/api/matches/${created.matchId}/answer`, {
          method: "POST",
          headers: await authedHeaders(jar),
          body: JSON.stringify({ promptId: p0.id, rawInput: hf.canonicalName }),
        }),
        { params: Promise.resolve({ matchId: created.matchId }) }
      );
      return created.matchId as string;
    };

    const m1 = await startAndScoreOne(acc1.jar);
    const m2 = await startAndScoreOne(acc2.jar);

    // Advance 3 hours (> 2h abandoned inactivity AND > 2h Ranked lifetime)
    clockMs += RANKED_RULES.matchLifetimeMs + 60 * 60 * 1000;

    // Trigger abandoned cleanup by creating a Casual match for another guest
    const casualCleanup = await createMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          host: "localhost:3000",
          "content-type": "application/json",
          "x-shooz-client-id": randomUUID(),
        },
        body: JSON.stringify({ mode: "casual" }),
      })
    );
    expect(casualCleanup.status).toBe(201);

    // Both Ranked matches MUST still exist in DB (never deleted by cleanup!)
    const stillThere = await pgHandle.db
      .select({ id: matches.id, completedAt: matches.completedAt })
      .from(matches)
      .where(and(eq(matches.mode, "ranked"), isNotNull(matches.rankedWeek)));
    expect(stillThere.map((r) => r.id).sort()).toEqual([m1, m2].sort());

    // Lazy close acc1 via GET /api/ranked
    const status1 = (await (
      await getRankedRoute(
        new NextRequest(`${ORIGIN}/api/ranked`, {
          headers: { cookie: acc1.jar.header() },
        })
      )
    ).json()) as RankedStatus;
    expect(status1).toMatchObject({
      open: true,
      openMatchId: null,
      matchesUsed: 1,
      matchesLeft: 14,
      weeklyScore: 100,
      rating: getNextRating(0, 100),
    });
    // Coins (10) paid once on lazy close!
    const w1 = await walletService.getWallet(acc1.playerId);
    expect(w1.shoozCoins).toBe(310);

    // Batch close acc2 via closeOverdueRankedMatches
    const batchResult = await closeOverdueRankedMatches({
      service: triviaService,
      batchSize: 10,
      nowMs: clockMs,
    });
    expect(batchResult.closedCount).toBe(1);
    const w2 = await walletService.getWallet(acc2.playerId);
    expect(w2.shoozCoins).toBe(310);
    const [rp2] = await pgHandle.db
      .select()
      .from(rankedPlayers)
      .where(eq(rankedPlayers.playerId, acc2.playerId));
    expect(rp2!.rating).toBe(getNextRating(0, 100));

    // Deleting acc1 cascades and removes ranked_players and ranked matches
    const delRes = await deleteAccountRoute(
      new NextRequest(`${ORIGIN}/api/account/delete`, {
        method: "POST",
        headers: await authedHeaders(acc1.jar),
        body: JSON.stringify({ displayName: "OverdueLazy" }),
      })
    );
    expect(delRes.status).toBe(200);
    expect(
      await pgHandle.db
        .select()
        .from(rankedPlayers)
        .where(eq(rankedPlayers.playerId, acc1.playerId))
    ).toHaveLength(0);
    expect(
      await pgHandle.db
        .select()
        .from(matches)
        .where(eq(matches.playerId, acc1.playerId))
    ).toHaveLength(0);
    expect(
      await pgHandle.db
        .select()
        .from(authUsers)
        .where(eq(authUsers.id, acc1.userId))
    ).toHaveLength(0);
  });

  it("handles small prompt banks by dropping oldest week exclusions first and today's Daily last, and prioritizes unseen prompts", async () => {
    const acc = await createSignedInAccount("SmallBankPlayer");
    // Build a 12-prompt bank: 7 will be today's Daily, 5 non-Daily
    const smallDataset: LoadedTriviaDataset = {
      prompts: dataset.prompts.slice(0, 12).map((p) => ({
        ...p,
        modePools: ["daily", "casual", "ranked"] as const,
        scheduledDate: null,
      })),
      entities: dataset.entities,
      isSyntheticFallback: false,
    };
    const smallService = createServerTriviaService({
      dataset: smallDataset,
      store: createPgTriviaStore({ db: pgHandle.db }),
      wallet: walletService,
      now: () => clockMs,
      rng: () => 0.1,
    });

    const dailyIds = new Set(
      smallService.getDailyPack("2026-12-29").map((p) => p.id)
    );
    const nonDailyIds = smallDataset.prompts
      .filter((p) => !dailyIds.has(p.id))
      .map((p) => p.id);
    expect(nonDailyIds).toHaveLength(5);

    const ctx = {
      kind: "account" as const,
      playerId: acc.playerId,
      userId: acc.userId,
      playerTag: acc.playerTag,
      setCookies: [] as const,
    };

    // Start match 1 -> must get all 5 non-Daily + 2 from Daily (7 total)
    const m1 = await runWithResolvedPlayer(ctx, () =>
      smallService.createMatch({ mode: "ranked", clientId: acc.playerId })
    );
    expect(m1.totalPrompts).toBe(7);
    const [row1] = await pgHandle.db
      .select()
      .from(matches)
      .where(eq(matches.id, m1.matchId));
    expect(row1!.state.promptIds).toHaveLength(7);
    for (const id of nonDailyIds) {
      expect(row1!.state.promptIds).toContain(id);
    }
    await runWithResolvedPlayer(ctx, () =>
      smallService.completeMatch(m1.matchId, { forfeit: true }, acc.playerId)
    );

    // Now test a 16-prompt bank: 7 Daily, 9 non-Daily -> Match 2 takes the 2 unseen non-Daily + 5 oldest week exclusions, ZERO from today's Daily!
    const bank16: LoadedTriviaDataset = {
      prompts: dataset.prompts.slice(0, 16).map((p) => ({
        ...p,
        modePools: ["daily", "casual", "ranked"] as const,
        scheduledDate: null,
      })),
      entities: dataset.entities,
      isSyntheticFallback: false,
    };
    const acc16 = await createSignedInAccount("Bank16Player");
    const ctx16 = {
      kind: "account" as const,
      playerId: acc16.playerId,
      userId: acc16.userId,
      playerTag: acc16.playerTag,
      setCookies: [] as const,
    };
    const svc16 = createServerTriviaService({
      dataset: bank16,
      store: createPgTriviaStore({ db: pgHandle.db }),
      wallet: walletService,
      now: () => clockMs,
      rng: () => 0.3,
    });
    const daily16 = new Set(svc16.getDailyPack("2026-12-29").map((p) => p.id));

    const r1 = await runWithResolvedPlayer(ctx16, () =>
      svc16.createMatch({ mode: "ranked", clientId: acc16.playerId })
    );
    const [r1Row] = await pgHandle.db
      .select()
      .from(matches)
      .where(eq(matches.id, r1.matchId));
    const r1Ids = r1Row!.state.promptIds;
    expect(r1Ids.every((id) => !daily16.has(id))).toBe(true);
    await runWithResolvedPlayer(ctx16, () =>
      svc16.completeMatch(r1.matchId, { forfeit: true }, acc16.playerId)
    );
    clockMs += 5_000;

    const r2 = await runWithResolvedPlayer(ctx16, () =>
      svc16.createMatch({ mode: "ranked", clientId: acc16.playerId })
    );
    const [r2Row] = await pgHandle.db
      .select()
      .from(matches)
      .where(eq(matches.id, r2.matchId));
    const r2Ids = r2Row!.state.promptIds;
    // Still 7 prompts, STILL 0 from today's Daily, and MUST include the 2 unseen non-Daily prompts!
    expect(r2Ids).toHaveLength(7);
    expect(r2Ids.every((id) => !daily16.has(id))).toBe(true);
    const unseenBeforeR2 = bank16.prompts
      .filter((p) => !daily16.has(p.id) && !r1Ids.includes(p.id))
      .map((p) => p.id);
    expect(unseenBeforeR2).toHaveLength(2);
    for (const id of unseenBeforeR2) {
      expect(r2Ids).toContain(id);
    }
  });

  it("lazily closes overdue Ranked matches on createMatch, resumeMatch, advancePrompt, and evaluateAnswer, and counts 0-answer quits", async () => {
    const startOne = async (jar: CookieJar) => {
      const res = await createMatchRoute(
        new NextRequest(`${ORIGIN}/api/matches`, {
          method: "POST",
          headers: await authedHeaders(jar),
          body: JSON.stringify({ mode: "ranked" }),
        })
      );
      expect(res.status).toBe(201);
      return (await res.json()) as {
        matchId: string;
        prompts: { id: string }[];
      };
    };

    // 1. Lazy close on createMatch (allows starting the next match cleanly)
    const accCreate = await createSignedInAccount("LazyCreate");
    const mCreate = await startOne(accCreate.jar);
    clockMs += RANKED_RULES.matchLifetimeMs;
    const mCreateNext = await startOne(accCreate.jar);
    expect(mCreateNext.matchId).not.toBe(mCreate.matchId);
    const [rowCreate] = await pgHandle.db
      .select()
      .from(matches)
      .where(eq(matches.id, mCreate.matchId));
    expect(rowCreate!.completedAt).not.toBeNull();

    // 2. Lazy close on resumeMatch -> 409 MATCH_COMPLETED and persists closed
    const accResume = await createSignedInAccount("LazyResume");
    const mResume = await startOne(accResume.jar);
    clockMs += RANKED_RULES.matchLifetimeMs;
    const resResume = await resumeMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches/${mResume.matchId}/resume`, {
        method: "POST",
        headers: await authedHeaders(accResume.jar),
      }),
      { params: Promise.resolve({ matchId: mResume.matchId }) }
    );
    expect(resResume.status).toBe(409);
    expect(await resResume.json()).toMatchObject({
      error: { code: "MATCH_COMPLETED" },
    });
    const [rowResume] = await pgHandle.db
      .select()
      .from(matches)
      .where(eq(matches.id, mResume.matchId));
    expect(rowResume!.completedAt).not.toBeNull();

    // 3. Lazy close on advancePrompt -> 409 MATCH_COMPLETED and persists closed
    const accAdv = await createSignedInAccount("LazyAdvance");
    const mAdv = await startOne(accAdv.jar);
    clockMs += RANKED_RULES.matchLifetimeMs;
    const resAdv = await advanceMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches/${mAdv.matchId}/advance`, {
        method: "POST",
        headers: await authedHeaders(accAdv.jar),
        body: JSON.stringify({ fromPromptIndex: 0 }),
      }),
      { params: Promise.resolve({ matchId: mAdv.matchId }) }
    );
    expect(resAdv.status).toBe(409);
    expect(await resAdv.json()).toMatchObject({
      error: { code: "MATCH_COMPLETED" },
    });
    const [rowAdv] = await pgHandle.db
      .select()
      .from(matches)
      .where(eq(matches.id, mAdv.matchId));
    expect(rowAdv!.completedAt).not.toBeNull();

    // 4. Lazy close on evaluateAnswer -> 409 MATCH_COMPLETED and persists closed
    const accAns = await createSignedInAccount("LazyAnswer");
    const mAns = await startOne(accAns.jar);
    clockMs += RANKED_RULES.matchLifetimeMs;
    const resAns = await answerMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches/${mAns.matchId}/answer`, {
        method: "POST",
        headers: await authedHeaders(accAns.jar),
        body: JSON.stringify({ promptId: mAns.prompts[0]!.id, rawInput: "Messi" }),
      }),
      { params: Promise.resolve({ matchId: mAns.matchId }) }
    );
    expect(resAns.status).toBe(409);
    expect(await resAns.json()).toMatchObject({
      error: { code: "MATCH_COMPLETED" },
    });
    const [rowAns] = await pgHandle.db
      .select()
      .from(matches)
      .where(eq(matches.id, mAns.matchId));
    expect(rowAns!.completedAt).not.toBeNull();

    // 5. Quitting Ranked with 0 answers counts as 1 of 15 with score 0 and updates rating
    const accQuit = await createSignedInAccount("QuitZero");
    const mQuit = await startOne(accQuit.jar);
    const quitRes = await completeMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches/${mQuit.matchId}/complete`, {
        method: "POST",
        headers: await authedHeaders(accQuit.jar),
        body: JSON.stringify({ forfeit: true }),
      }),
      { params: Promise.resolve({ matchId: mQuit.matchId }) }
    );
    expect(quitRes.status).toBe(200);
    const quitBody = await quitRes.json();
    expect(quitBody.summary).toMatchObject({
      baseScore: 0,
      shoozCoinsEarned: 0,
      forfeitedWithoutAnswers: true,
      ranked: {
        ratingBefore: 0,
        ratingAfter: 0,
        matchesLeft: 14,
      },
    });
    const quitProfile = await (
      await getProfileRoute(
        new NextRequest(`${ORIGIN}/api/account/profile`, {
          headers: { cookie: accQuit.jar.header() },
        })
      )
    ).json();
    expect(quitProfile.ranked).toEqual({
      rating: 0,
      division: "sunday_league",
      bestDivision: "sunday_league",
      matchesPlayed: 1,
      badges: [],
    });
  });

  it("prioritizes prompts never seen in any mode, then longest time since last had", async () => {
    const acc = await createSignedInAccount("HistoryOrder");
    // 20-prompt bank: 7 today's Daily + 13 non-Daily
    const bank20: LoadedTriviaDataset = {
      prompts: dataset.prompts.slice(0, 20).map((p) => ({
        ...p,
        modePools: ["daily", "casual", "ranked"] as const,
        scheduledDate: null,
      })),
      entities: dataset.entities,
      isSyntheticFallback: false,
    };
    const svc = createServerTriviaService({
      dataset: bank20,
      store: createPgTriviaStore({ db: pgHandle.db }),
      wallet: walletService,
      now: () => clockMs,
      rng: () => 0.2,
    });
    const ctx = {
      kind: "account" as const,
      playerId: acc.playerId,
      userId: acc.userId,
      playerTag: acc.playerTag,
      setCookies: [] as const,
    };
    const dailyIds = new Set(svc.getDailyPack("2026-12-29").map((p) => p.id));
    const nonDaily = bank20.prompts
      .filter((p) => !dailyIds.has(p.id))
      .map((p) => p.id);
    expect(nonDaily).toHaveLength(13);

    // Play Casual #1 at t0 covering nonDaily[0..6] (7 prompts)
    const c1 = await runWithResolvedPlayer(ctx, () =>
      svc.createMatch({ mode: "casual", clientId: acc.playerId })
    );
    const c1Ids = new Set(c1.prompts.map((p) => p.id));
    // Play Casual #2 at t0 + 10s covering the remaining 6 nonDaily + 1 from c1
    clockMs += 10_000;
    const c2 = await runWithResolvedPlayer(ctx, () =>
      svc.createMatch({ mode: "casual", clientId: acc.playerId })
    );
    const c2Ids = new Set(c2.prompts.map((p) => p.id));

    // Only prompts in c1 and NOT in c2 are "older" (t0); prompts in c2 are "newer" (t0 + 10s);
    // any nonDaily in neither c1 nor c2 are "unseen".
    const unseenNonDaily = nonDaily.filter((id) => !c1Ids.has(id) && !c2Ids.has(id));
    const olderOnly = nonDaily.filter((id) => c1Ids.has(id) && !c2Ids.has(id));
    expect(olderOnly.length).toBeGreaterThanOrEqual(5);

    clockMs += 10_000;
    const r = await runWithResolvedPlayer(ctx, () =>
      svc.createMatch({ mode: "ranked", clientId: acc.playerId })
    );
    const [rRow] = await pgHandle.db
      .select()
      .from(matches)
      .where(eq(matches.id, r.matchId));
    const picked = new Set(rRow!.state.promptIds);
    expect(picked.size).toBe(7);
    // Every unseen prompt must be picked first, and every older-only prompt before newer c2 prompts!
    for (const id of unseenNonDaily) {
      expect(picked.has(id)).toBe(true);
    }
    const neededFromOlder = Math.min(olderOnly.length, 7 - unseenNonDaily.length);
    const pickedFromOlder = olderOnly.filter((id) => picked.has(id));
    expect(pickedFromOlder.length).toBe(neededFromOlder);
  });
});
