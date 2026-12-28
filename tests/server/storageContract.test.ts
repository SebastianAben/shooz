// @vitest-environment node
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as getDailyStatusRoute } from "@/app/api/matches/daily-status/route";
import { POST as createMatchRoute } from "@/app/api/matches/route";
import { GET as getWalletRoute } from "@/app/api/wallet/route";
import { GACHA_ECONOMY } from "@/contracts/gacha";
import { GOAL_TIER_BASE_POINTS, MATCH_CONFIG, type GoalTier } from "@/contracts/game";
import { closeDb, matches, players, wallets } from "@/db";
import { normalizeFootballText } from "@/engine/match/normalize";
import { ALL_STAR_MIX } from "@/repositories/local/gachaBanners";
import type {
  CuratedEntityRecord,
  CuratedPromptRecord,
  LoadedTriviaDataset,
} from "@/server/trivia/datasetLoader";
import { createPgTriviaStore } from "@/server/trivia/pgTriviaStore";
import {
  TriviaServiceError,
  createLocalServerStore,
  createServerTriviaService,
  setServerTriviaServiceForTesting,
  type ServerTriviaStore,
  type StoredServerMatch,
} from "@/server/trivia/serverTriviaService";
import { createPgWalletStore } from "@/server/wallet/pgWalletStore";
import {
  createDefaultWallet,
  createLocalWalletStore,
  createWalletService,
  setServerWalletServiceForTesting,
  type WalletStore,
} from "@/server/wallet";

import {
  acquireTestPgDatabase,
  assertSafeTestDatabaseUrl,
  type TestPgHandle,
} from "../helpers/pgTestDb";

const BASE_TIME = Date.parse("2026-12-27T12:00:00.000Z");
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() || "";

function buildDataset(count = 16): LoadedTriviaDataset {
  const prompts: CuratedPromptRecord[] = [];
  const entities: CuratedEntityRecord[] = [];
  const tiers: GoalTier[] = ["tap_in", "inside_box", "outside_box", "screamer", "half_field"];

  for (let i = 1; i <= count; i += 1) {
    const promptId = `contract-prompt-${String(i).padStart(2, "0")}`;
    const answers = tiers.map((tier, tierIdx) => {
      const canonicalName = `Player ${i} ${tier.replace("_", " ")}`;
      const normalizedCanonical = normalizeFootballText(canonicalName);
      entities.push({
        id: `contract-ent-${i}-${tierIdx}`,
        canonicalName,
        normalizedCanonical,
        aliases: [`cp${i}t${tierIdx}`],
        subtitle: "Europe · Forward",
        category: "player",
      });
      return {
        id: `${promptId}-ans-${tierIdx}`,
        promptId,
        canonicalName,
        normalizedCanonical,
        aliases: [`cp${i}t${tierIdx}`],
        rarityTier: tier,
        basePoints: GOAL_TIER_BASE_POINTS[tier],
        pickCount: [500, 200, 100, 40, 2][tierIdx]!,
        hintCountry: "England",
        hintEra: "2010s",
      };
    });

    prompts.push({
      id: promptId,
      promptText: `SYNTHETIC_FIXTURE Contract Prompt #${i}`,
      questionText: `SYNTHETIC_FIXTURE Contract Prompt #${i}`,
      cutoffNote: "Up to 2025/26",
      eraConstraint: "Up to 2025/26",
      category: "player",
      answerEntityType: "player",
      modePools: ["daily", "casual", "ranked"],
      scheduledDate: null,
      sourceNote: "SYNTHETIC_FIXTURE",
      verifiedAt: "2026-12-27",
      packId: "curated-core",
      packLabel: "Curated Core",
      hintMetadataAvailable: true,
      answers,
    });
  }

  return { prompts, entities, isSyntheticFallback: false };
}

interface HarnessContext {
  readonly walletStore: WalletStore;
  readonly triviaStore: ServerTriviaStore;
  readonly recreateStores: () => {
    readonly walletStore: WalletStore;
    readonly triviaStore: ServerTriviaStore;
  };
  readonly cleanup: () => Promise<void>;
}

interface StoreBackend {
  readonly name: string;
  readonly skip?: boolean;
  readonly setupOnce?: () => Promise<void>;
  readonly teardownOnce?: () => Promise<void>;
  readonly createHarness: () => Promise<HarnessContext>;
}

let sharedPgHandle: TestPgHandle | null = null;

async function getUnusedLocalPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = createNetServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Could not determine ephemeral port")));
        return;
      }
      const { port } = address;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

const BACKENDS: readonly StoreBackend[] = [
  {
    name: "memory",
    createHarness: async () => {
      const walletStore = createLocalWalletStore({ persistFilePath: null });
      const triviaStore = createLocalServerStore({ persistFilePath: null });
      return {
        walletStore,
        triviaStore,
        recreateStores: () => ({ walletStore, triviaStore }),
        cleanup: async () => {},
      };
    },
  },
  {
    name: "file",
    createHarness: async () => {
      const dir = mkdtempSync(join(tmpdir(), "fk-contract-file-"));
      const walletFile = join(dir, "wallets.json");
      const triviaFile = join(dir, "local-state.json");
      const make = () => ({
        walletStore: createLocalWalletStore({ persistFilePath: walletFile }),
        triviaStore: createLocalServerStore({ persistFilePath: triviaFile }),
      });
      const initial = make();
      return {
        ...initial,
        recreateStores: make,
        cleanup: async () => {
          rmSync(dir, { recursive: true, force: true });
        },
      };
    },
  },
  {
    name: "postgresql",
    skip: TEST_DATABASE_URL.length === 0,
    setupOnce: async () => {
      sharedPgHandle = await acquireTestPgDatabase(TEST_DATABASE_URL);
    },
    teardownOnce: async () => {
      if (sharedPgHandle) {
        await sharedPgHandle.close();
        sharedPgHandle = null;
      }
    },
    createHarness: async () => {
      if (!sharedPgHandle) {
        throw new Error("PostgreSQL test database is not initialized.");
      }
      await sharedPgHandle.truncateAll();
      const { db } = sharedPgHandle;
      const make = () => ({
        walletStore: createPgWalletStore({ db }),
        triviaStore: createPgTriviaStore({ db }),
      });
      const initial = make();
      return {
        ...initial,
        recreateStores: make,
        cleanup: async () => {},
      };
    },
  },
];

describe("TEST_DATABASE_URL safety guard & HMR store invalidation", () => {
  it("refuses any database whose name does not end in _test", () => {
    expect(() =>
      assertSafeTestDatabaseUrl("postgresql://localhost:5432/shooz_dev")
    ).toThrow(/_test/);
    expect(() =>
      assertSafeTestDatabaseUrl("postgresql://localhost:5432/postgres")
    ).toThrow(/_test/);
    expect(() => assertSafeTestDatabaseUrl("not-a-url")).toThrow(/valid PostgreSQL URL/);
    expect(
      assertSafeTestDatabaseUrl("postgresql://localhost:5432/shooz_test")
    ).toBe("postgresql://localhost:5432/shooz_test");
  });

  it("discards stale pre-HMR store objects left on globalThis", async () => {
    const { getServerTriviaService, getSharedServerTriviaStore } = await import(
      "@/server/trivia"
    );
    const { getServerWalletService } = await import("@/server/wallet");
    const globals = globalThis as unknown as {
      __shoozServerWalletService?: unknown;
      __shoozServerWalletStore?: unknown;
      __shoozServerTriviaService?: unknown;
      __shoozServerTriviaStore?: unknown;
    };

    const oldWalletStore = { getWallet: () => null, updateWallet: () => null };
    const oldTriviaStore = {
      getMatch: () => null,
      listPlayedUnfinishedMatchIds: () => [],
    };
    globals.__shoozServerWalletStore = oldWalletStore;
    globals.__shoozServerWalletService = { __serviceVersion: 3 };
    globals.__shoozServerTriviaStore = oldTriviaStore;
    globals.__shoozServerTriviaService = { __serviceVersion: 11 };

    try {
      const freshWallet = getServerWalletService();
      expect(globals.__shoozServerWalletStore).not.toBe(oldWalletStore);
      await expect(freshWallet.getWallet(randomUUID())).resolves.toMatchObject({
        shoozCoins: GACHA_ECONOMY.startingShoozCoins,
      });

      const freshTriviaStore = getSharedServerTriviaStore();
      expect(freshTriviaStore).not.toBe(oldTriviaStore);
      const freshTrivia = getServerTriviaService();
      await expect(freshTrivia.getDailyStatus(randomUUID())).resolves.toMatchObject({
        attempt: null,
      });
    } finally {
      setServerWalletServiceForTesting(undefined);
      setServerTriviaServiceForTesting(undefined);
    }
  });
});

for (const backend of BACKENDS) {
  const describeSuite = backend.skip ? describe.skip : describe;

  describeSuite(`Storage contract (${backend.name})`, () => {
    const dataset = buildDataset(16);
    let harness: HarnessContext;

    beforeAll(async () => {
      await backend.setupOnce?.();
    });

    afterAll(async () => {
      await backend.teardownOnce?.();
    });

    beforeEach(async () => {
      harness = await backend.createHarness();
    });

    afterEach(async () => {
      await harness.cleanup();
    });

    it("two simultaneous answers to one prompt give one result and one pick count", async () => {
      let nowMs = BASE_TIME;
      const service = createServerTriviaService({
        dataset,
        store: harness.triviaStore,
        now: () => nowMs,
      });
      const playerId = randomUUID();
      const created = await service.createMatch({ mode: "casual", clientId: playerId });
      const prompt = dataset.prompts.find((p) => p.id === created.prompts[0]!.id)!;
      const answer = prompt.answers.find((a) => a.rarityTier === "half_field")!;
      const beforePicks = await harness.triviaStore.getPickCount(
        prompt.id,
        answer.normalizedCanonical,
        answer.pickCount
      );

      nowMs = Date.parse(created.previewEndsAtIso);

      // Identical concurrent submissions: idempotent retry returns one identical result and increments pick count once.
      const [first, second] = await Promise.all([
        service.evaluateAnswer(
          created.matchId,
          { promptId: prompt.id, rawInput: answer.canonicalName },
          playerId
        ),
        service.evaluateAnswer(
          created.matchId,
          { promptId: prompt.id, rawInput: answer.canonicalName },
          playerId
        ),
      ]);

      expect(first).toEqual(second);
      expect(first.isCorrect).toBe(true);
      const afterSamePicks = await harness.triviaStore.getPickCount(
        prompt.id,
        answer.normalizedCanonical,
        answer.pickCount
      );
      expect(afterSamePicks).toBe(beforePicks + 1);

      const stored = await harness.triviaStore.getMatch(created.matchId);
      expect(stored?.results).toHaveLength(1);

      // Advance to prompt 2 and send two simultaneous DIFFERENT answers: one succeeds, one gets 409, one pick count total.
      const adv = await service.advancePrompt(created.matchId, playerId, { fromPromptIndex: 0 });
      nowMs = Date.parse(adv.previewEndsAtIso);
      const prompt2 = dataset.prompts.find((p) => p.id === created.prompts[1]!.id)!;
      const ansA = prompt2.answers.find((a) => a.rarityTier === "tap_in")!;
      const ansB = prompt2.answers.find((a) => a.rarityTier === "screamer")!;
      const beforeA = await harness.triviaStore.getPickCount(
        prompt2.id,
        ansA.normalizedCanonical,
        ansA.pickCount
      );
      const beforeB = await harness.triviaStore.getPickCount(
        prompt2.id,
        ansB.normalizedCanonical,
        ansB.pickCount
      );

      const settled = await Promise.allSettled([
        service.evaluateAnswer(
          created.matchId,
          { promptId: prompt2.id, rawInput: ansA.canonicalName },
          playerId
        ),
        service.evaluateAnswer(
          created.matchId,
          { promptId: prompt2.id, rawInput: ansB.canonicalName },
          playerId
        ),
      ]);

      const fulfilled = settled.filter((r) => r.status === "fulfilled");
      const rejected = settled.filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
        statusCode: 409,
        code: "PROMPT_ALREADY_ANSWERED",
      });

      const afterA = await harness.triviaStore.getPickCount(
        prompt2.id,
        ansA.normalizedCanonical,
        ansA.pickCount
      );
      const afterB = await harness.triviaStore.getPickCount(
        prompt2.id,
        ansB.normalizedCanonical,
        ansB.pickCount
      );
      expect((afterA - beforeA) + (afterB - beforeB)).toBe(1);
    });

    it("20 simultaneous credits with one pay key pay once", async () => {
      const wallet = createWalletService({ store: harness.walletStore });
      const playerId = randomUUID();
      const payKey = `match-${randomUUID()}`;
      // Only a player who exists is paid: his match cannot exist without him.
      await harness.walletStore.updateWallet(playerId, () => ({ wallet: createDefaultWallet(), value: null }));

      const results = await Promise.all(
        Array.from({ length: 20 }, () => wallet.creditMatchCoins(playerId, payKey, 50))
      );

      const creditedCount = results.filter((r) => r.credited).length;
      expect(creditedCount).toBe(1);
      expect((await wallet.getWallet(playerId)).shoozCoins).toBe(
        GACHA_ECONOMY.startingShoozCoins + 50
      );
    });

    it("two simultaneous pulls when there are coins for one give one success", async () => {
      const wallet = createWalletService({
        store: harness.walletStore,
        randomInt: () => 0,
      });
      const playerId = randomUUID();
      // Spend 200 of the starting 300 coins so exactly 100 coins remain (enough for 1 pull only).
      await wallet.pull(playerId, {
        bannerId: ALL_STAR_MIX.id,
        count: 1,
        payWith: "shooz_coins",
        requestId: randomUUID(),
      });
      await wallet.pull(playerId, {
        bannerId: ALL_STAR_MIX.id,
        count: 1,
        payWith: "shooz_coins",
        requestId: randomUUID(),
      });
      expect((await wallet.getWallet(playerId)).shoozCoins).toBe(100);

      const settled = await Promise.allSettled([
        wallet.pull(playerId, {
          bannerId: ALL_STAR_MIX.id,
          count: 1,
          payWith: "shooz_coins",
          requestId: randomUUID(),
        }),
        wallet.pull(playerId, {
          bannerId: ALL_STAR_MIX.id,
          count: 1,
          payWith: "shooz_coins",
          requestId: randomUUID(),
        }),
      ]);

      const fulfilled = settled.filter((r) => r.status === "fulfilled");
      const rejected = settled.filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
        statusCode: 409,
        code: "NOT_ENOUGH_COINS",
      });
      expect((await wallet.getWallet(playerId)).shoozCoins).toBe(0);
    });

    it("the same requestId twice at the same time gives one charge and the same items", async () => {
      const wallet = createWalletService({ store: harness.walletStore });
      const playerId = randomUUID();
      const requestId = randomUUID();

      const [first, second] = await Promise.all([
        wallet.pull(playerId, {
          bannerId: ALL_STAR_MIX.id,
          count: 1,
          payWith: "shooz_coins",
          requestId,
        }),
        wallet.pull(playerId, {
          bannerId: ALL_STAR_MIX.id,
          count: 1,
          payWith: "shooz_coins",
          requestId,
        }),
      ]);

      expect(first.items).toEqual(second.items);
      expect((await wallet.getWallet(playerId)).shoozCoins).toBe(
        GACHA_ECONOMY.startingShoozCoins - ALL_STAR_MIX.costShoozCoins
      );
    });

    it("two simultaneous Daily creations give one match", async () => {
      const service = createServerTriviaService({
        dataset,
        store: harness.triviaStore,
        now: () => BASE_TIME,
      });
      const playerId = randomUUID();

      const settled = await Promise.allSettled([
        service.createMatch({ mode: "daily", clientId: playerId }),
        service.createMatch({ mode: "daily", clientId: playerId }),
      ]);

      const fulfilled = settled.filter((r) => r.status === "fulfilled");
      const rejected = settled.filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);

      const created = (fulfilled[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof service.createMatch>>>).value;
      expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
        statusCode: 409,
        code: "DAILY_IN_PROGRESS",
        details: {
          matchId: created.matchId,
          existingMatchId: created.matchId,
        },
      });

      const status = await service.getDailyStatus(playerId);
      expect(status.attempt).toEqual({ matchId: created.matchId, summary: null });
    });

    it("keeps the auto-recorded final timeout saved before NO_MORE_PROMPTS is thrown", async () => {
      let nowMs = BASE_TIME;
      const service = createServerTriviaService({
        dataset,
        store: harness.triviaStore,
        now: () => nowMs,
      });
      const playerId = randomUUID();
      const created = await service.createMatch({ mode: "casual", clientId: playerId });

      // Play prompts 0..5 normally.
      let previewEndsAtMs = Date.parse(created.previewEndsAtIso);
      let answerDeadlineMs = Date.parse(created.answerDeadlineIso);
      for (let i = 0; i < 6; i += 1) {
        nowMs = previewEndsAtMs;
        await service.evaluateAnswer(
          created.matchId,
          { promptId: created.prompts[i]!.id, rawInput: "wrong" },
          playerId
        );
        const adv = await service.advancePrompt(created.matchId, playerId, { fromPromptIndex: i });
        previewEndsAtMs = Date.parse(adv.previewEndsAtIso);
        answerDeadlineMs = Date.parse(adv.answerDeadlineIso);
      }

      // Let prompt 6 (index 6) expire without calling evaluateAnswer, then call advancePrompt.
      nowMs = answerDeadlineMs + MATCH_CONFIG.serverLatencyToleranceMs + 50;
      await expect(
        service.advancePrompt(created.matchId, playerId, { fromPromptIndex: 6 })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: "NO_MORE_PROMPTS",
      });

      // The auto-recorded timeout for prompt 6 MUST have survived the throw!
      const stored = await harness.triviaStore.getMatch(created.matchId);
      expect(stored?.results).toHaveLength(7);
      expect(stored?.results[6]).toMatchObject({
        promptId: created.prompts[6]!.id,
        outcome: "miss",
        timedOut: true,
      });

      // And completeMatch can immediately finish using the persisted 7th result.
      const completed = await service.completeMatch(created.matchId, {}, playerId);
      expect(completed.summary.results).toHaveLength(7);
    });

    it("pays a match crashed between saving and crediting on the next wallet read, once", async () => {
      let nowMs = BASE_TIME;
      const playerId = randomUUID();
      const baseWallet = createWalletService({ store: harness.walletStore });

      // Wrap wallet so creditMatchCoins simulates a crash right after the match is saved with coinsPending=true.
      const crashingWallet = {
        ...baseWallet,
        creditMatchCoins: async () => {
          throw new TriviaServiceError(503, "WALLET_UNAVAILABLE", "Simulated crash before crediting");
        },
      };

      const serviceBeforeCrash = createServerTriviaService({
        dataset,
        store: harness.triviaStore,
        wallet: crashingWallet,
        now: () => nowMs,
      });

      const created = await serviceBeforeCrash.createMatch({ mode: "casual", clientId: playerId });
      let previewEndsAtMs = Date.parse(created.previewEndsAtIso);
      for (let i = 0; i < 7; i += 1) {
        nowMs = previewEndsAtMs;
        const prompt = dataset.prompts.find((p) => p.id === created.prompts[i]!.id)!;
        const tapIn = prompt.answers.find((a) => a.rarityTier === "tap_in")!;
        await serviceBeforeCrash.evaluateAnswer(
          created.matchId,
          { promptId: prompt.id, rawInput: tapIn.canonicalName },
          playerId
        );
        if (i < 6) {
          const adv = await serviceBeforeCrash.advancePrompt(created.matchId, playerId, {
            fromPromptIndex: i,
          });
          previewEndsAtMs = Date.parse(adv.previewEndsAtIso);
        }
      }

      const completed = await serviceBeforeCrash.completeMatch(created.matchId, {}, playerId);
      expect(completed.summary.shoozCoinsEarned).toBe(27);
      expect((await harness.triviaStore.getMatch(created.matchId))?.coinsPending).toBe(true);

      // Restart with healthy stores/services.
      const restarted = harness.recreateStores();
      const healthyWallet = createWalletService({ store: restarted.walletStore });
      createServerTriviaService({
        dataset,
        store: restarted.triviaStore,
        wallet: healthyWallet,
        now: () => nowMs,
      });

      // Next wallet read pays once and clears coinsPending.
      const afterFirstRead = await healthyWallet.getWallet(playerId);
      expect(afterFirstRead.shoozCoins).toBe(GACHA_ECONOMY.startingShoozCoins + 27);
      expect((await restarted.triviaStore.getMatch(created.matchId))?.coinsPending).toBeFalsy();

      // Reading again never pays twice.
      const afterSecondRead = await healthyWallet.getWallet(playerId);
      expect(afterSecondRead.shoozCoins).toBe(GACHA_ECONOMY.startingShoozCoins + 27);
    });
  });
}

const describePgOnly = TEST_DATABASE_URL.length === 0 ? describe.skip : describe;

describePgOnly("PostgreSQL-specific guarantees", () => {
  const dataset = buildDataset(16);
  let pgHandle: TestPgHandle;

  beforeAll(async () => {
    pgHandle = await acquireTestPgDatabase(TEST_DATABASE_URL);
  });

  afterAll(async () => {
    await pgHandle.close();
  });

  beforeEach(async () => {
    await pgHandle.truncateAll();
  });

  afterEach(async () => {
    await closeDb();
    setServerTriviaServiceForTesting(undefined);
    setServerWalletServiceForTesting(undefined);
    vi.unstubAllEnvs();
  });

  it("finishes 30 simultaneous match completions with the normal pool size (max 10)", async () => {
    const db = pgHandle.db;
    const walletStore = createPgWalletStore({ db });
    const triviaStore = createPgTriviaStore({ db });
    const wallet = createWalletService({ store: walletStore });
    let nowMs = BASE_TIME;
    const service = createServerTriviaService({
      dataset,
      store: triviaStore,
      wallet,
      now: () => nowMs,
    });

    const playersList = Array.from({ length: 30 }, () => randomUUID());
    const matchIds: string[] = [];

    for (const playerId of playersList) {
      const created = await service.createMatch({ mode: "casual", clientId: playerId });
      nowMs = Date.parse(created.previewEndsAtIso);
      const prompt = dataset.prompts.find((p) => p.id === created.prompts[0]!.id)!;
      const tapIn = prompt.answers.find((a) => a.rarityTier === "tap_in")!;
      await service.evaluateAnswer(
        created.matchId,
        { promptId: prompt.id, rawInput: tapIn.canonicalName },
        playerId
      );
      matchIds.push(created.matchId);
    }

    // Complete all 30 simultaneously with forfeit:true (each pays 1 coin -> exercises match tx + wallet tx + clear tx concurrently).
    const completed = await Promise.all(
      matchIds.map((matchId, idx) =>
        service.completeMatch(matchId, { forfeit: true }, playersList[idx]!)
      )
    );
    expect(completed).toHaveLength(30);

    const walletsAfter = await Promise.all(
      playersList.map((playerId) => wallet.getWallet(playerId))
    );
    expect(walletsAfter.every((w) => w.shoozCoins === GACHA_ECONOMY.startingShoozCoins + 1)).toBe(
      true
    );
  });

  it("keeps more than 500 completed matches and prunes expired abandoned unfinished matches while keeping today's Daily and played-unfinished matches", async () => {
    const db = pgHandle.db;
    const triviaStore = createPgTriviaStore({ db });
    const playerId = randomUUID();
    const makeMatch = (
      id: string,
      overrides: Partial<StoredServerMatch> = {}
    ): StoredServerMatch => ({
      matchId: id,
      clientId: playerId,
      mode: "casual",
      theme: "matchday",
      equippedSkinId: GACHA_ECONOMY.starterSkinId,
      skinBonusActive: true,
      promptIds: ["p1"],
      currentPromptIndex: 0,
      promptStartedAtMs: BASE_TIME,
      previewEndsAtMs: BASE_TIME + 3_000,
      answerDeadlineMs: BASE_TIME + 28_000,
      answerDurationMs: 25_000,
      hintUsed: false,
      rarityUpgradeUsed: false,
      animationSelector: { lastVariant: null, lastAnimationByOutcome: {} },
      results: [],
      baseScore: 0,
      skinBonusScore: 0,
      totalScore: 0,
      dailyDateUtc: null,
      startedAtIso: new Date(BASE_TIME).toISOString(),
      completedAtIso: null,
      summary: null,
      ...overrides,
    });

    // Save 505 completed matches directly (in batches to stay fast).
    for (let i = 0; i < 505; i += 1) {
      const ts = BASE_TIME + i * 1_000;
      const iso = new Date(ts).toISOString();
      await triviaStore.saveMatch(
        makeMatch(`completed-${i}`, {
          startedAtIso: iso,
          completedAtIso: iso,
          summary: {
            matchId: `completed-${i}`,
            mode: "casual",
            totalPrompts: 1,
            correctCount: 0,
            baseScore: 0,
            skinBonusScore: 0,
            totalScore: 0,
            maxBaseScore: 100,
            skinBonusActive: true,
            equippedSkinId: GACHA_ECONOMY.starterSkinId,
            shoozCoinsEarned: 0,
            gachaTicketsEarned: 0,
            results: [],
            dailyDateUtc: null,
            completedAtIso: iso,
          },
        })
      );
    }

    // Add 3 unfinished matches from 3 hours earlier (past the 2h window):
    const oldMs = BASE_TIME - 3 * 60 * 60 * 1000;
    const oldIso = new Date(oldMs).toISOString();
    // 1) Abandoned casual (not all prompts answered) -> MUST be deleted when next match is created
    await triviaStore.saveMatch(
      makeMatch("abandoned-old", {
        promptStartedAtMs: oldMs,
        previewEndsAtMs: oldMs + 3_000,
        answerDeadlineMs: oldMs + 28_000,
        startedAtIso: oldIso,
      })
    );
    // 2) Today's unfinished Daily -> MUST be kept
    await triviaStore.saveMatch(
      makeMatch("today-daily-old", {
        mode: "daily",
        dailyDateUtc: "2026-12-27",
        promptStartedAtMs: oldMs,
        previewEndsAtMs: oldMs + 3_000,
        answerDeadlineMs: oldMs + 28_000,
        startedAtIso: oldIso,
      })
    );
    // 3) Old unfinished match with all prompts answered -> MUST be kept (still owes coins!)
    await triviaStore.saveMatch(
      makeMatch("played-unfinished-old", {
        promptStartedAtMs: oldMs,
        previewEndsAtMs: oldMs + 3_000,
        answerDeadlineMs: oldMs + 28_000,
        startedAtIso: oldIso,
        results: [
          {
            promptId: "p1",
            promptIndex: 0,
            isCorrect: true,
            normalizedInput: "messi",
            matchedCanonicalName: "Lionel Messi",
            outcome: "tap_in",
            basePoints: 10,
            skinBonusPoints: 0,
            totalPoints: 10,
            communityPickPercentage: 50,
            animationId: "tap_in_back_post",
            timedOut: false,
            evaluatedAtIso: oldIso,
          },
        ],
      })
    );

    // Creating a new match triggers abandoned-match retention cleanup, NEVER deletes completed matches.
    await triviaStore.createMatch(makeMatch("trigger-new", { startedAtIso: new Date(BASE_TIME + 600_000).toISOString(), promptStartedAtMs: BASE_TIME + 600_000 }));

    const [countRow] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(matches)
      .where(sql`${matches.completedAt} IS NOT NULL`);
    expect(countRow?.count).toBe(505);

    expect(await triviaStore.getMatch("abandoned-old")).toBeNull();
    expect(await triviaStore.getMatch("today-daily-old")).not.toBeNull();
    expect(await triviaStore.getMatch("played-unfinished-old")).not.toBeNull();
  });

  it("reading an unknown player wallet creates no rows, changed:false writes nothing, and deleting player cascades", async () => {
    const db = pgHandle.db;
    const walletStore = createPgWalletStore({ db });
    const triviaStore = createPgTriviaStore({ db });
    const wallet = createWalletService({ store: walletStore });
    const service = createServerTriviaService({
      dataset,
      store: triviaStore,
      wallet,
      now: () => BASE_TIME,
    });

    const ghostId = randomUUID();
    await wallet.getWallet(ghostId);
    expect(await db.select().from(players).where(eq(players.id, ghostId))).toHaveLength(0);
    expect(await db.select().from(wallets).where(eq(wallets.playerId, ghostId))).toHaveLength(0);

    // changed:false writes nothing even inside updateWallet
    await walletStore.updateWallet(ghostId, () => ({
      wallet: {
        shoozCoins: 300,
        gachaTickets: 1,
        jerseyShards: 0,
        ownedSkinIds: [GACHA_ECONOMY.starterSkinId],
        equippedSkinId: GACHA_ECONOMY.starterSkinId,
        pityByBanner: {},
        importedLegacy: false,
        paidMatchIds: [],
        recentRequests: [],
      },
      value: "noop",
      changed: false,
    }));
    expect(await db.select().from(players).where(eq(players.id, ghostId))).toHaveLength(0);
    expect(await db.select().from(wallets).where(eq(wallets.playerId, ghostId))).toHaveLength(0);

    // Real mutation + match creates player, wallet, match; playerId is read from column, not JSONB state; cascade removes owned rows.
    const realPlayer = randomUUID();
    const match = await service.createMatch({ mode: "daily", clientId: realPlayer });
    await wallet.creditMatchCoins(realPlayer, "m-1", 10);
    const [row] = await db.select().from(matches).where(eq(matches.id, match.matchId));
    expect(row?.playerId).toBe(realPlayer);
    expect(row?.state.clientId).toBeNull();
    expect((await triviaStore.getMatch(match.matchId))?.clientId).toBe(realPlayer);

    await db.delete(players).where(eq(players.id, realPlayer));
    expect(await db.select().from(wallets).where(eq(wallets.playerId, realPlayer))).toHaveLength(0);
    expect(await db.select().from(matches).where(eq(matches.id, match.matchId))).toHaveLength(0);
  });

  it("answers 409 WALLET_BUSY when PostgreSQL lock timeout expires", async () => {
    const db = pgHandle.db;
    const playerId = randomUUID();
    const shortLockStore = createPgWalletStore({ db, lockTimeoutMs: 50 });
    const wallet = createWalletService({ store: shortLockStore });

    // Hold the player's advisory lock in a separate transaction while shortLockStore tries to update.
    let releaseLock!: () => void;
    let lockAcquired!: () => void;
    const locked = new Promise<void>((resolve) => {
      lockAcquired = resolve;
    });
    const hold = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });

    const holder = db.transaction(async (tx) => {
      const digest = (await import("node:crypto"))
        .createHash("sha256")
        .update(`fk:wallet:${playerId.toLowerCase()}`)
        .digest();
      const k1 = digest.readInt32BE(0);
      const k2 = digest.readInt32BE(4);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${k1}::int, ${k2}::int)`);
      lockAcquired();
      await hold;
    });

    await locked;
    try {
      await expect(wallet.creditMatchCoins(playerId, "m-busy", 10)).rejects.toMatchObject({
        statusCode: 409,
        code: "WALLET_BUSY",
      });
    } finally {
      releaseLock();
      await holder;
    }
  });

  it("answers a locked match with a 503 the match screen retries, and still shows the wallet", async () => {
    const db = pgHandle.db;
    const playerId = randomUUID();
    const service = createServerTriviaService({
      dataset,
      store: createPgTriviaStore({ db, lockTimeoutMs: 50 }),
      now: () => BASE_TIME,
    });
    const created = await service.createMatch({ mode: "casual", clientId: playerId });

    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let markLocked!: () => void;
    const locked = new Promise<void>((resolve) => {
      markLocked = resolve;
    });
    const holder = db.transaction(async (tx) => {
      await tx.select().from(matches).where(eq(matches.id, created.matchId)).for("update");
      markLocked();
      await hold;
    });

    await locked;
    try {
      await expect(service.resumeMatch(created.matchId, playerId)).rejects.toMatchObject({
        statusCode: 503,
        code: "MATCH_BUSY",
      });

      // Coins are paid even when the match cannot be marked as paid yet.
      const wallet = createWalletService({ store: createPgWalletStore({ db }) });
      wallet.attachPendingCoinsSource({
        listPendingCoinMatches: async () => [
          { matchId: created.matchId, coins: 10, payKey: created.matchId },
        ],
        clearMatchCoinsPending: async () => {
          throw new TriviaServiceError(503, "MATCH_BUSY", "Match is busy. Please try again.");
        },
      });
      await wallet.getWallet(playerId);
      expect((await wallet.getWallet(playerId)).shoozCoins).toBe(
        GACHA_ECONOMY.startingShoozCoins + 10
      );
    } finally {
      release();
      await holder;
    }
  });

  it("returns 503 with no SQL or connection text and creates no file when the database is down", async () => {
    const deadPort = await getUnusedLocalPort();
    const deadUrl = `postgresql://127.0.0.1:${deadPort}/shooz_test`;
    const tempDir = mkdtempSync(join(tmpdir(), "fk-db-down-"));
    const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(tempDir);

    try {
      vi.stubEnv("DATABASE_URL", deadUrl);
      vi.stubEnv("NODE_ENV", "development");
      vi.stubEnv("VITEST", "");
      await closeDb();
      setServerWalletServiceForTesting(undefined);
      setServerTriviaServiceForTesting(undefined);

      const playerId = randomUUID();
      const walletRes = await getWalletRoute(
        new NextRequest("http://localhost:3000/api/wallet", {
          headers: { "x-shooz-client-id": playerId },
        })
      );
      expect(walletRes.status).toBe(503);
      const walletText = await walletRes.text();
      expect(walletText).not.toMatch(/127\.0\.0\.1|postgresql:\/\/|ECONNREFUSED|SELECT|INSERT/i);

      const statusRes = await getDailyStatusRoute(
        new NextRequest("http://localhost:3000/api/matches/daily-status", {
          headers: { "x-shooz-client-id": playerId },
        })
      );
      expect(statusRes.status).toBe(503);
      const statusText = await statusRes.text();
      expect(statusText).not.toMatch(/127\.0\.0\.1|postgresql:\/\/|ECONNREFUSED|SELECT|INSERT/i);

      const createRes = await createMatchRoute(
        new NextRequest("http://localhost:3000/api/matches", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ mode: "daily", clientId: playerId }),
        })
      );
      expect(createRes.status).toBe(503);
      const createText = await createRes.text();
      expect(createText).not.toMatch(/127\.0\.0\.1|postgresql:\/\/|ECONNREFUSED|SELECT|INSERT/i);

      // Must NEVER fall back to creating .data files!
      expect(existsSync(join(tempDir, ".data", "wallets.json"))).toBe(false);
      expect(existsSync(join(tempDir, ".data", "local-state.json"))).toBe(false);
    } finally {
      cwdSpy.mockRestore();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
