import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { authUsers, matches, players, rankedPlayers, wallets } from "@/db";
import { runWithResolvedPlayer } from "@/server/identity";
import { loadAccountProfile } from "@/server/identity/playerProfile";
import { loadCuratedDataset } from "@/server/trivia/datasetLoader";
import { createPgTriviaStore } from "@/server/trivia/pgTriviaStore";
import { createServerTriviaService, type ServerTriviaService } from "@/server/trivia/serverTriviaService";
import { createPgWalletStore } from "@/server/wallet/pgWalletStore";
import { createWalletService, type WalletService } from "@/server/wallet";
import { acquireTestPgDatabase, type TestPgHandle } from "../helpers/pgTestDb";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() ?? "";
const describePg = TEST_DATABASE_URL ? describe : describe.skip;
const START = Date.parse("2026-12-29T10:00:00.000Z");
const HOUR = 3_600_000;
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const dataset = loadCuratedDataset();

/** What three reviews of PB11 found on the server (29 December 2026). */
describePg("PB11 review: the server (PostgreSQL)", () => {
  let pg: TestPgHandle;
  let clock = START;
  let wallet: WalletService;
  let service: ServerTriviaService;

  beforeAll(async () => {
    pg = await acquireTestPgDatabase(TEST_DATABASE_URL);
  });
  beforeEach(async () => {
    await pg.truncateAll();
    clock = START;
    const store = createPgTriviaStore({ db: pg.db, lockTimeoutMs: 200 });
    wallet = createWalletService({ store: createPgWalletStore({ db: pg.db }) });
    service = createServerTriviaService({ dataset, store, wallet, now: () => clock });
  });
  afterAll(async () => {
    await pg?.close();
  });

  async function addAccount(n: number): Promise<string> {
    const id = uuid(n);
    await pg.db.insert(authUsers).values({ id: `user-${n}`, name: "", email: `${n}@example.test` });
    await pg.db.insert(players).values({ id, userId: `user-${n}`, displayName: `P_${n}` });
    return id;
  }
  const answerOf = (promptId: string, tier: string) =>
    dataset.prompts.find((p) => p.id === promptId)!.answers.find((a) => a.rarityTier === tier)!.canonicalName;

  /** Starts a Ranked match and answers the first `count` questions, 50 points each. */
  async function start(id: string, count: number, tier = "outside_box"): Promise<string> {
    const match = await service.createMatch({ mode: "ranked", clientId: id, callerKind: "account" });
    let prompt = match.prompts[0]!;
    for (let i = 0; i < count; i += 1) {
      clock += 4_000;
      await service.evaluateAnswer(match.matchId, { promptId: prompt.id, rawInput: answerOf(prompt.id, tier) }, id);
      if (i < 6) prompt = (await service.advancePrompt(match.matchId, id)).prompt;
    }
    return match.matchId;
  }
  const row = async (matchId: string) => (await pg.db.select().from(matches).where(eq(matches.id, matchId)))[0]!;

  it("closes every overdue match although one is damaged and one is locked", async () => {
    const ids = await Promise.all([1, 2, 3, 4].map(addAccount));
    const open: string[] = [];
    for (const id of ids) open.push(await start(id, 1));
    await pg.db.execute(sql`UPDATE matches SET state = '{}' WHERE id = ${open[0]!}`);
    clock += 3 * HOUR;
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await pg.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM players WHERE id = ${ids[1]!} FOR UPDATE`);
      expect(await service.closeOverdueRankedMatches({ batchSize: 1 })).toEqual({ closedCount: 2, failedCount: 2, damagedMatchIds: [open[0]] });
    });
    log.mockRestore();
    expect((await row(open[2]!)).completedAt).not.toBeNull();
    expect((await row(open[3]!)).completedAt).not.toBeNull();
    expect((await row(open[1]!)).completedAt).toBeNull();
  });

  it("never brings a deleted account back to pay its coins", async () => {
    const id = await addAccount(1);
    await start(id, 2);
    await pg.db.delete(authUsers).where(eq(authUsers.id, "user-1"));
    await expect(wallet.creditMatchCoins(id, "late", 10)).rejects.toMatchObject({ code: "SIGN_IN_AGAIN" });
    expect(await pg.db.select().from(players)).toHaveLength(0);
    expect(await pg.db.select().from(wallets)).toHaveLength(0);
  });

  it("refuses to give up a match that went on in another tab", async () => {
    const id = await addAccount(1);
    const matchId = await start(id, 1);
    const elsewhere = await service.resumeMatch(matchId, id);
    expect(elsewhere.resumes).toBe(1);
    await expect(service.completeMatch(matchId, { forfeit: true, resumes: 0 }, id)).rejects.toMatchObject({ code: "MATCH_RESUMED" });
    expect((await row(matchId)).completedAt).toBeNull();
    await service.completeMatch(matchId, { forfeit: true, resumes: 1 }, id);
    // Asking again with an old number only reads the result.
    expect((await service.completeMatch(matchId, { forfeit: true, resumes: 0 }, id)).summary.baseScore).toBe(50);
  });

  it("lets a guest finish a Ranked match from before PB11, without a rating", async () => {
    const guest = uuid(9);
    await service.createMatch({ mode: "casual", clientId: guest });
    const [casual] = await pg.db.select().from(matches);
    const state = { ...casual!.state, mode: "ranked" as const, results: casual!.state.promptIds.map((promptId, promptIndex) => ({
      promptId, promptIndex, isCorrect: false, normalizedInput: "x", matchedCanonicalName: null, outcome: "miss" as const,
      basePoints: 0, skinBonusPoints: 0, totalPoints: 0, communityPickPercentage: null,
      animationId: "miss_fingertip_save" as const, timedOut: false, evaluatedAtIso: new Date(START).toISOString(),
    })) };
    await pg.db.update(matches).set({ mode: "ranked", allPromptsAnswered: true, state });
    await runWithResolvedPlayer({ kind: "guest", playerId: guest, playerTag: "t", setCookies: [] }, () => service.settlePlayedMatches(guest));
    expect((await pg.db.select().from(matches))[0]!.completedAt).not.toBeNull();
    expect(await pg.db.select().from(rankedPlayers)).toHaveLength(0);
  });

  it("closes a match two hours after its start, and not a moment earlier, when it is only looked at", async () => {
    const id = await addAccount(1);
    const matchId = await start(id, 1);
    clock = START + 2 * HOUR - 1;
    expect((await service.getMatchPublicState(matchId, id))!.phase).not.toBe("summary");
    clock = START + 2 * HOUR;
    const state = await service.getMatchPublicState(matchId, id);
    expect(state).toMatchObject({ phase: "summary", baseScore: 50 });
    expect(state!.prompts).toHaveLength(2);
    expect((await row(matchId)).completedAt).not.toBeNull();
  });

  it("pays the finished match although it is closed late and only the last question ran out", async () => {
    const id = await addAccount(1);
    const matchId = await start(id, 6);
    clock = START + 2 * HOUR + 1;
    await service.closeOverdueRankedMatches();
    expect((await row(matchId)).state.summary).toMatchObject({ baseScore: 300, shoozCoinsEarned: 50 });
    expect((await wallet.getWallet(id)).shoozCoins).toBe(350);
  });

  it("counts a match that was left everywhere, and keeps the best division after going down", async () => {
    const id = await addAccount(1);
    await pg.db.insert(rankedPlayers).values({ playerId: id, rating: 810, division: "semi_pro", bestDivision: "pro", matchesFinished: 20 });
    const matchId = await start(id, 1);
    await service.completeMatch(matchId, { forfeit: true }, id);
    const profile = await loadAccountProfile(pg.db, id, clock);
    expect(profile.matchesPlayed).toBe(1);
    expect(profile.goals.outside_box).toBe(1);
    // 810 + (250 - 810) / 8 = 740: more than 100 below Semi-Pro, and within 100 of Amateur's limit.
    expect(profile.ranked).toEqual({ rating: 740, division: "amateur", bestDivision: "pro", matchesPlayed: 1, badges: [] });
    expect((await service.listRecentMatches(5, id)).map((m) => m.matchId)).toEqual([matchId]);
  });
});
