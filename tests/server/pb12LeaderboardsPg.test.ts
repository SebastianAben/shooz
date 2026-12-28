import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { LeaderboardId, LeaderboardRow } from "@/contracts/leaderboards";
import { authUsers, matches, players, rankedPlayers, rankedWeeks, wallets } from "@/db";
import { RANKED_DIVISIONS } from "@/contracts/leaderboard";
import { loadAnonymousLeaderboardPage, loadLeaderboardPage } from "@/server/leaderboards";
import { createServerTriviaService, type StoredServerMatch } from "@/server/trivia/serverTriviaService";
import { createPgTriviaStore } from "@/server/trivia/pgTriviaStore";
import { loadCuratedDataset } from "@/server/trivia/datasetLoader";
import { createDefaultWallet } from "@/server/wallet/walletStore";
import { acquireTestPgDatabase, type TestPgHandle } from "../helpers/pgTestDb";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() ?? "";
const describePg = TEST_DATABASE_URL ? describe : describe.skip;

const NOW = Date.parse("2026-12-29T10:00:00.000Z");
const DAY = "2026-12-29";
const WEEK = "2026-W53";
const BOARDS: readonly LeaderboardId[] = ["daily", "weekly", "global"];
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

interface Entry {
  readonly id: string;
  readonly name: string;
  readonly score: number;
  readonly detail: number;
  readonly atMs: number;
}

describePg("PB12: leaderboards (PostgreSQL)", () => {
  let pg: TestPgHandle;

  beforeAll(async () => {
    pg = await acquireTestPgDatabase(TEST_DATABASE_URL);
  });
  beforeEach(async () => {
    await pg.truncateAll();
  });
  afterAll(async () => {
    await pg?.close();
  });

  async function addAccounts(count: number, from = 0): Promise<{ id: string; name: string }[]> {
    const rows = Array.from({ length: count }, (_, i) => ({ id: uuid(from + i), name: `P_${from + i}` }));
    await pg.db.insert(authUsers).values(rows.map(({ id }) => ({ id: `user-${id}`, name: "", email: `${id}@example.test` })));
    await pg.db.insert(players).values(rows.map(({ id, name }) => ({ id, userId: `user-${id}`, displayName: name })));
    return rows;
  }

  async function addDaily(entry: Entry & { readonly day?: string; readonly answered?: boolean }): Promise<void> {
    await pg.db.insert(matches).values({
      id: `daily-${entry.id}-${entry.day ?? DAY}`,
      playerId: entry.id,
      mode: "daily",
      dailyDateUtc: entry.day ?? DAY,
      startedAt: new Date(entry.atMs - 60_000),
      lastActivityAt: new Date(entry.atMs),
      completedAt: new Date(entry.atMs),
      baseScore: entry.score,
      totalScore: entry.score,
      correctCount: entry.answered === false ? null : entry.detail,
      state: {} as StoredServerMatch,
    });
  }

  /** Few different values, so most players are equal in something. */
  function randomEntries(accounts: readonly { id: string; name: string }[], seed: number): Entry[] {
    let s = seed;
    const next = (n: number) => (s = (s * 1103515245 + 12345) % 2147483648) % n;
    return accounts.map(({ id, name }) => ({
      id, name, score: next(4) * 100, detail: next(3) + 10, atMs: NOW - next(3) * 1000,
    }));
  }

  async function fill(entries: readonly Entry[]): Promise<void> {
    for (const entry of entries) await addDaily(entry);
    await pg.db.insert(rankedWeeks).values(entries.map((e) => ({
      weekId: WEEK, playerId: e.id, weeklyScore: e.score, bestScore: e.detail, matchesFinished: 3,
      division: "pro" as const, reachedAt: new Date(e.atMs),
    })));
    await pg.db.insert(rankedPlayers).values(entries.map((e) => ({
      playerId: e.id, rating: e.score, division: "pro" as const, bestDivision: "pro" as const,
      matchesFinished: e.detail, updatedAt: new Date(e.atMs),
    })));
  }

  const sorted = (board: LeaderboardId, entries: readonly Entry[]) =>
    [...entries].sort((a, b) =>
      b.score - a.score ||
      (board === "global" ? 0 : b.detail - a.detail) ||
      a.atMs - b.atMs ||
      (a.id < b.id ? -1 : 1)
    );

  it("gives every board the order of a simple sort, across pages, and every player his own place", async () => {
    const entries = randomEntries(await addAccounts(60), 7);
    await fill(entries);
    for (const board of BOARDS) {
      const expected = sorted(board, entries);
      const rows: LeaderboardRow[] = [];
      for (let offset: number | null = 0; offset !== null; ) {
        const page = await loadLeaderboardPage(pg.db, { board, offset, viewerId: null, nowMs: NOW });
        expect(page.totalPlayers).toBe(60);
        expect(page.me).toBeNull();
        rows.push(...page.rows);
        offset = page.nextOffset;
      }
      expect(rows.map((r) => r.displayName), board).toEqual(expected.map((e) => e.name));
      expect(rows.map((r) => r.rank)).toEqual(expected.map((_, i) => i + 1));

      for (const place of [0, 1, 17, 24, 25, 59]) {
        const viewer = expected[place]!;
        const page = await loadLeaderboardPage(pg.db, { board, offset: 0, viewerId: viewer.id, nowMs: NOW });
        expect(page.me, `${board} ${place}`).toMatchObject({ rank: place + 1, displayName: viewer.name, score: viewer.score, isMe: true });
        expect(page.rows.filter((r) => r.isMe)).toHaveLength(place < 25 ? 1 : 0);
      }
    }
  });

  it("leaves out guests, unfinished and unanswered Dailies, other days and weeks, and short careers", async () => {
    const [a, b, c] = await addAccounts(3);
    await pg.db.insert(players).values({ id: uuid(900) });
    const base = { score: 300, detail: 5, atMs: NOW };
    await addDaily({ ...a!, ...base });
    await addDaily({ ...b!, ...base, day: "2026-12-28" });
    await addDaily({ ...c!, ...base, answered: false });
    await addDaily({ id: uuid(900), name: "", ...base });
    await pg.db.insert(rankedWeeks).values([
      { weekId: WEEK, playerId: a!.id, weeklyScore: 1, bestScore: 1, matchesFinished: 1, division: "pro", reachedAt: new Date(NOW) },
      { weekId: "2026-W52", playerId: b!.id, weeklyScore: 9, bestScore: 9, matchesFinished: 1, division: "pro", reachedAt: new Date(NOW) },
    ]);
    await pg.db.insert(rankedPlayers).values([
      { playerId: a!.id, rating: 10, division: "pro", bestDivision: "pro", matchesFinished: 10 },
      { playerId: b!.id, rating: 99, division: "pro", bestDivision: "pro", matchesFinished: 9 },
    ]);
    for (const board of BOARDS) {
      const page = await loadLeaderboardPage(pg.db, { board, offset: 0, viewerId: b!.id, nowMs: NOW });
      expect(page.rows.map((r) => r.displayName), board).toEqual([a!.name]);
      expect(page).toMatchObject({ totalPlayers: 1, me: null, nextOffset: null, viewer: { signedIn: true, rankedMatches: 9 } });
    }
  });

  it("starts empty on a new day and a new week", async () => {
    await fill(randomEntries(await addAccounts(3), 1));
    const at = (board: LeaderboardId, iso: string) =>
      loadLeaderboardPage(pg.db, { board, offset: 0, viewerId: null, nowMs: Date.parse(iso) });
    expect((await at("daily", "2026-12-29T23:59:59.999Z")).rows).toHaveLength(3);
    expect(await at("daily", "2026-12-30T00:00:00.000Z")).toMatchObject({ rows: [], period: "2026-12-30", resetsAtIso: "2026-12-31T00:00:00.000Z" });
    expect((await at("weekly", "2027-01-03T23:59:59.999Z")).rows).toHaveLength(3);
    expect(await at("weekly", "2027-01-04T00:00:00.000Z")).toMatchObject({ rows: [], period: "2027-W01", resetsAtIso: "2027-01-11T00:00:00.000Z" });
    expect((await at("global", "2027-01-04T00:00:00.000Z")).rows.length).toBeGreaterThan(0);
  });

  it("asks the database once in ten seconds for readers without an account", async () => {
    const [a, b] = await addAccounts(2);
    const read = (nowMs: number) => loadAnonymousLeaderboardPage(pg.db, "daily", 0, nowMs);
    await addDaily({ ...a!, score: 10, detail: 1, atMs: NOW });
    const [first, second] = await Promise.all([read(NOW), read(NOW)]);
    expect(second).toBe(first);
    await addDaily({ ...b!, score: 20, detail: 1, atMs: NOW });
    expect((await read(NOW + 9_999)).totalPlayers).toBe(1);
    expect((await read(NOW + 10_000)).rows.map((r) => r.displayName)).toEqual([b!.name, a!.name]);
    expect((await read(NOW + 86_400_000)).totalPlayers).toBe(0);
  });

  it("never sends an id or an email, follows a new name, and drops a deleted account", async () => {
    const entries = randomEntries(await addAccounts(4), 3);
    await fill(entries);
    await pg.db.execute(sql`UPDATE players SET display_name = 'Renamed' WHERE id = ${uuid(1)}`);
    await pg.db.execute(sql`DELETE FROM "user" WHERE id = ${`user-${uuid(2)}`}`);
    for (const board of BOARDS) {
      const page = await loadLeaderboardPage(pg.db, { board, offset: 0, viewerId: uuid(0), nowMs: NOW });
      const text = JSON.stringify(page);
      expect(text).not.toMatch(/0000-4000-8000|example\.test|user-/);
      expect(page.rows.map((r) => r.displayName).sort()).toEqual(["P_0", "P_3", "Renamed"]);
      expect(page.totalPlayers).toBe(3);
    }
  });

  it("shows the skin that is worn now", async () => {
    const [a] = await addAccounts(1);
    await addDaily({ ...a!, score: 10, detail: 1, atMs: NOW });
    await pg.db.insert(wallets).values({ ...createDefaultWallet(), playerId: a!.id, equippedSkinId: "skin-bear", ownedSkinIds: ["skin-bear"] } as typeof wallets.$inferInsert);
    const page = await loadLeaderboardPage(pg.db, { board: "daily", offset: 0, viewerId: null, nowMs: NOW });
    expect(page.rows[0]).toMatchObject({ equippedSkinId: "skin-bear", division: null, score: 10 });
  });

  it("reads each page through the board's own index", async () => {
    await pg.db.execute(sql`INSERT INTO "user" (id, name, email) SELECT 'u' || n, '', n || '@example.test' FROM generate_series(1, 5000) n`);
    await pg.db.execute(sql`INSERT INTO players (id, user_id, display_name) SELECT 'p' || n, 'u' || n, 'N_' || n FROM generate_series(1, 5000) n`);
    await pg.db.execute(sql`INSERT INTO ranked_weeks SELECT ${WEEK}, 'p' || n, n % 3500, n % 700, 3, 'pro', now() FROM generate_series(1, 5000) n`);
    await pg.db.execute(sql`INSERT INTO ranked_players SELECT 'p' || n, n % 3500, 'pro', 'pro', now(), 12 FROM generate_series(1, 5000) n`);
    await pg.db.execute(sql`INSERT INTO matches (id, player_id, mode, daily_date_utc, started_at, last_activity_at, completed_at, base_score, correct_count, state)
      SELECT 'm' || n, 'p' || n, 'daily', ${DAY}, now(), now(), now(), n % 700, n % 8, '{}' FROM generate_series(1, 5000) n`);
    await pg.db.execute(sql`ANALYZE`);
    const plans: string[] = [];
    // The same statements as the page, with EXPLAIN in front.
    const spy = new Proxy(pg.db, {
      get(target, key) {
        if (key !== "transaction") return Reflect.get(target, key);
        return (run: (tx: unknown) => Promise<unknown>, options: object) =>
          target.transaction(async (tx) => run({
            execute: async (query: ReturnType<typeof sql>) => {
              const plan = await tx.execute<{ "QUERY PLAN": string }>(sql`EXPLAIN ${query}`);
              plans.push(plan.rows.map((r) => r["QUERY PLAN"]).join("\n"));
              return tx.execute(query);
            },
          }), options);
      },
    });
    const indexes = { daily: "matches_daily_board_idx", weekly: "ranked_weeks_board_idx", global: "ranked_players_board_idx" };
    for (const board of BOARDS) {
      plans.length = 0;
      const page = await loadLeaderboardPage(spy as typeof pg.db, { board, offset: 475, viewerId: null, nowMs: NOW });
      expect(page.rows).toHaveLength(25);
      expect(page.nextOffset).toBeNull();
      expect(plans[0], board).toContain(indexes[board]);
    }
  });

  it("gives a real Daily a place only when something was answered", async () => {
    const accounts = await addAccounts(2);
    let clock = NOW;
    const dataset = loadCuratedDataset();
    const service = createServerTriviaService({ dataset, store: createPgTriviaStore({ db: pg.db }), now: () => clock });
    for (const [index, { id }] of accounts.entries()) {
      const match = await service.createMatch({ mode: "daily", clientId: id });
      for (let i = 0; i < 7; i += 1) {
        clock += 4_000;
        if (index === 0 && i === 0) {
          const { answers } = dataset.prompts.find((p) => p.id === match.prompts[0]!.id)!;
          await service.evaluateAnswer(match.matchId, { promptId: match.prompts[0]!.id, rawInput: answers[0]!.canonicalName }, id);
        } else clock += 30_000;
        if (i < 6) await service.advancePrompt(match.matchId, id);
      }
      await service.completeMatch(match.matchId, {}, id);
    }
    const page = await loadLeaderboardPage(pg.db, { board: "daily", offset: 0, viewerId: accounts[1]!.id, nowMs: NOW });
    expect(page.rows.map((r) => [r.displayName, r.detail])).toEqual([["P_0", 1]]);
    expect(page.me).toBeNull();
  });

  it("keeps the time of a rating that a match did not change", async () => {
    const [a] = await addAccounts(1);
    await pg.db.insert(rankedPlayers).values({ playerId: a!.id, rating: 3, division: "sunday_league", bestDivision: "sunday_league", matchesFinished: 10, updatedAt: new Date(NOW - 86_400_000) });
    const service = createServerTriviaService({ dataset: loadCuratedDataset(), store: createPgTriviaStore({ db: pg.db }), now: () => NOW });
    const match = await service.createMatch({ mode: "ranked", clientId: a!.id, callerKind: "account" });
    // 3 + round((0 - 3) / 8) = 3
    await service.completeMatch(match.matchId, { forfeit: true }, a!.id);
    expect((await pg.db.select().from(rankedPlayers))[0]).toMatchObject({ rating: 3, matchesFinished: 11, updatedAt: new Date(NOW - 86_400_000) });
  });

  it("is written with every finished Ranked match", async () => {
    const [a] = await addAccounts(1);
    let clock = NOW;
    const dataset = loadCuratedDataset();
    const service = createServerTriviaService({ dataset, store: createPgTriviaStore({ db: pg.db }), now: () => clock });
    const answer = (id: string, tier: string) => dataset.prompts.find((p) => p.id === id)!.answers.find((x) => x.rarityTier === tier)!.canonicalName;
    /** Answers the first question for the points of one tier, then quits. */
    const play = async (tier: string) => {
      clock += 60_000;
      const match = await service.createMatch({ mode: "ranked", clientId: a!.id, callerKind: "account" });
      clock += 4_000;
      await service.evaluateAnswer(match.matchId, { promptId: match.prompts[0]!.id, rawInput: answer(match.prompts[0]!.id, tier) }, a!.id);
      await service.completeMatch(match.matchId, { forfeit: true }, a!.id);
      return clock;
    };
    const scores = ["outside_box", "half_field", "tap_in", "tap_in", "tap_in"];
    let reached = 0;
    for (const tier of scores) reached = await play(tier);
    await play("tap_in"); // The sixth match is no better than the fifth.
    const [week] = await pg.db.select().from(rankedWeeks);
    const [player] = await pg.db.select().from(rankedPlayers);
    expect(week).toMatchObject({ weekId: WEEK, weeklyScore: 180, bestScore: 100, matchesFinished: 6, division: player!.division });
    expect(week!.reachedAt.getTime()).toBe(reached);
    expect(player!.matchesFinished).toBe(6);
    expect(RANKED_DIVISIONS.map((d) => d.id)).toContain(week!.division);
  });
});
