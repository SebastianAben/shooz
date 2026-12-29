import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RankedDivision } from "@/contracts/leaderboard";
import { authUsers, matches, players, rankedClosedWeeks, rankedPlayers, rankedWeekResults, rankedWeeks, wallets } from "@/db";
import { loadAccountProfile } from "@/server/identity/playerProfile";
import { closeRankedWeeks, loadRankedNews, markRankedNewsSeen } from "@/server/ranked";
import { loadCuratedDataset } from "@/server/trivia/datasetLoader";
import { createPgTriviaStore } from "@/server/trivia/pgTriviaStore";
import { createServerTriviaService, type ServerTriviaService } from "@/server/trivia/serverTriviaService";
import { createWalletService } from "@/server/wallet";
import { createPgWalletStore } from "@/server/wallet/pgWalletStore";
import { acquireTestPgDatabase, type TestPgHandle } from "../helpers/pgTestDb";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() ?? "";
const describePg = TEST_DATABASE_URL ? describe : describe.skip;

const MONDAY = Date.parse("2027-01-04T00:00:00.000Z");
const HOUR = 3_600_000;
const WEEK = "2026-W53";
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

describePg("PB13: closing Ranked weeks (PostgreSQL)", () => {
  let pg: TestPgHandle;
  let clock: number;
  let service: ServerTriviaService;
  const dataset = loadCuratedDataset();

  beforeAll(async () => {
    pg = await acquireTestPgDatabase(TEST_DATABASE_URL);
  });
  beforeEach(async () => {
    await pg.truncateAll();
    clock = MONDAY - HOUR;
    service = createServerTriviaService({
      dataset, store: createPgTriviaStore({ db: pg.db }), now: () => clock,
      wallet: createWalletService({ store: createPgWalletStore({ db: pg.db }) }),
    });
  });
  afterAll(async () => {
    await pg?.close();
  });

  const close = (nowMs: number) => closeRankedWeeks({ db: pg.db, service, nowMs });
  async function addAccount(n: number): Promise<string> {
    await pg.db.insert(authUsers).values({ id: `user-${n}`, name: "", email: `${n}@example.test` });
    await pg.db.insert(players).values({ id: uuid(n), userId: `user-${n}`, displayName: `P_${n}` });
    return uuid(n);
  }
  async function addWeek(n: number, matchesFinished: number, division: RankedDivision, weeklyScore = 1000 - n, weekId = WEEK): Promise<void> {
    await pg.db.insert(rankedWeeks).values({ weekId, playerId: uuid(n), weeklyScore, bestScore: 1, matchesFinished, division, reachedAt: new Date(MONDAY - HOUR) });
  }
  const results = () => pg.db.select().from(rankedWeekResults).orderBy(rankedWeekResults.weekId, rankedWeekResults.place);
  const tickets = async (n: number) =>
    (await pg.db.select().from(wallets).where(eq(wallets.playerId, uuid(n))))[0]?.gachaTickets ?? null;

  it("gives places, tickets per division from five matches on, and pays them once", async () => {
    const divisions: RankedDivision[] = ["sunday_league", "amateur", "semi_pro", "pro", "world_class", "shooz_legend"];
    for (let n = 1; n <= 6; n += 1) {
      await addAccount(n);
      await addWeek(n, 5, divisions[n - 1]!);
    }
    await addAccount(7);
    await addWeek(7, 4, "shooz_legend");

    expect(await close(MONDAY + 2 * HOUR - 1)).toEqual({ closedWeeks: [], paidPlayers: 0, failedPayments: 0 });
    expect(await close(MONDAY + 2 * HOUR)).toEqual({ closedWeeks: [WEEK], paidPlayers: 6, failedPayments: 0 });
    expect((await results()).map((r) => [r.place, r.playerId, r.tickets])).toEqual(
      [1, 2, 3, 5, 7, 10, 0].map((reward, i) => [i + 1, uuid(i + 1), reward])
    );
    // A new wallet starts with one ticket.
    expect(await Promise.all([1, 2, 3, 4, 5, 6, 7].map(tickets))).toEqual([2, 3, 4, 6, 8, 11, null]);

    expect(await close(MONDAY + 3 * HOUR)).toEqual({ closedWeeks: [], paidPlayers: 0, failedPayments: 0 });
    expect(await tickets(6)).toBe(11);
    expect((await pg.db.select().from(rankedClosedWeeks))[0]).toMatchObject({ weekId: WEEK, players: 7 });
  });

  it("pays every player once when five servers close at the same moment", async () => {
    for (let n = 1; n <= 20; n += 1) {
      await addAccount(n);
      await addWeek(n, 5, "pro", 500);
    }
    const all = await Promise.all(Array.from({ length: 5 }, () => close(MONDAY + 2 * HOUR)));
    // One that found the lock taken leaves the week to the other.
    await close(MONDAY + 2 * HOUR);
    expect(all.flatMap((r) => r.closedWeeks)).toEqual([WEEK]);
    expect(await results()).toHaveLength(20);
    for (let n = 1; n <= 20; n += 1) expect(await tickets(n)).toBe(6);
  });

  it("goes on after a crash between closing and paying, and past one wallet that cannot be paid", async () => {
    for (const n of [1, 2, 3]) {
      await addAccount(n);
      await addWeek(n, 5, "amateur");
    }
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await pg.db.execute(sql`CREATE FUNCTION fail_two() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.player_id = '${sql.raw(uuid(2))}' THEN RAISE EXCEPTION 'broken'; END IF; RETURN NEW; END $$`);
    await pg.db.execute(sql`CREATE TRIGGER fail_two BEFORE INSERT ON wallets FOR EACH ROW EXECUTE FUNCTION fail_two()`);
    try {
      expect(await close(MONDAY + 2 * HOUR)).toEqual({ closedWeeks: [WEEK], paidPlayers: 2, failedPayments: 1 });
      expect(await loadRankedNews(pg.db, uuid(2))).toBeNull();
    } finally {
      await pg.db.execute(sql`DROP TRIGGER fail_two ON wallets`);
      await pg.db.execute(sql`DROP FUNCTION fail_two`);
      log.mockRestore();
    }
    expect(await close(MONDAY + 2 * HOUR)).toEqual({ closedWeeks: [], paidPlayers: 1, failedPayments: 0 });
    expect(await Promise.all([1, 2, 3].map(tickets))).toEqual([3, 3, 3]);
  });

  it("closes all weeks that were missed, oldest first, and keeps rating and division", async () => {
    await addAccount(1);
    for (const weekId of ["2026-W51", "2026-W52", WEEK]) await addWeek(1, 5, "amateur", 100, weekId);
    await pg.db.insert(rankedPlayers).values({ playerId: uuid(1), rating: 900, division: "amateur", bestDivision: "pro", matchesFinished: 15 });
    expect((await close(MONDAY + 2 * HOUR)).closedWeeks).toEqual(["2026-W51", "2026-W52", WEEK]);
    expect(await tickets(1)).toBe(7);
    expect((await pg.db.select().from(rankedPlayers))[0]).toMatchObject({ rating: 900, division: "amateur" });
    const profile = await loadAccountProfile(pg.db, uuid(1), clock);
    expect(profile.ranked).toBeNull();

    expect(await loadRankedNews(pg.db, uuid(1))).toMatchObject({ latest: { weekId: WEEK, place: 1, players: 1, tickets: 2 }, rewardedWeeks: 3, totalTickets: 6 });
    await markRankedNewsSeen(pg.db, uuid(1), "2026-W52");
    expect(await loadRankedNews(pg.db, uuid(1))).toMatchObject({ rewardedWeeks: 1, totalTickets: 2 });
    await markRankedNewsSeen(pg.db, uuid(1), WEEK);
    expect(await loadRankedNews(pg.db, uuid(1))).toBeNull();
  });

  it("counts a match from Sunday 23:59 that ends on Monday for the old week", async () => {
    const id = await addAccount(1);
    await addWeek(1, 4, "sunday_league", 0);
    clock = MONDAY - 60_000;
    const match = await service.createMatch({ mode: "ranked", clientId: id, callerKind: "account" });
    clock += 4_000;
    const promptId = match.prompts[0]!.id;
    const rawInput = dataset.prompts.find((p) => p.id === promptId)!.answers.find((a) => a.rarityTier === "half_field")!.canonicalName;
    await service.evaluateAnswer(match.matchId, { promptId, rawInput }, id);
    // Left open: the job itself ends it two hours after its start.
    clock = MONDAY + 2 * HOUR;
    // Four of the matches are only in the weekly row here, so the row is written anew with this one.
    await pg.db.execute(sql`INSERT INTO matches (id, player_id, mode, ranked_week, started_at, last_activity_at, completed_at, base_score, correct_count, state)
      SELECT 'old' || n, ${id}, 'ranked', ${WEEK}, now(), now(), now(), 10, 1, '{}' FROM generate_series(1, 4) n`);
    expect(await close(clock)).toMatchObject({ closedWeeks: [WEEK], paidPlayers: 1 });
    expect((await results())[0]).toMatchObject({ matchesFinished: 5, weeklyScore: 140, tickets: 1 });
    const status = await service.getRankedStatus(id);
    expect(status).toMatchObject({ weekId: "2027-W01", matchesLeft: 15, weeklyScore: 0 });
  });

  it("gives nothing for five matches without an answer", async () => {
    const id = await addAccount(1);
    for (let i = 0; i < 5; i += 1) {
      const { matchId } = await service.createMatch({ mode: "ranked", clientId: id, callerKind: "account" });
      await service.completeMatch(matchId, { forfeit: true }, id);
    }
    await close(MONDAY + 2 * HOUR);
    expect((await results())[0]).toMatchObject({ place: 1, matchesFinished: 0, tickets: 0 });
  });

  it("waits for a match that cannot be closed yet, but not longer than a day", async () => {
    const id = await addAccount(1);
    await addWeek(1, 5, "pro");
    clock = MONDAY - 60_000;
    const { matchId } = await service.createMatch({ mode: "ranked", clientId: id, callerKind: "account" });
    await pg.db.execute(sql`UPDATE matches SET state = '{}' WHERE id = ${matchId}`);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await close(MONDAY + 3 * HOUR)).closedWeeks).toEqual([]);
    expect((await close(MONDAY + 27 * HOUR)).closedWeeks).toEqual([WEEK]);
    log.mockRestore();
  });

  it("never closes a week, or a newer one, over a match that is only locked", async () => {
    for (const n of [1, 2]) await addAccount(n);
    await addWeek(2, 5, "pro");
    // An open match of the week before, and the server was off for two days.
    clock = MONDAY - 7 * 24 * HOUR - 60_000;
    const { matchId } = await service.createMatch({ mode: "ranked", clientId: uuid(1), callerKind: "account" });
    const later = MONDAY + 48 * HOUR;
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await pg.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM players WHERE id = ${uuid(1)} FOR UPDATE`);
      expect((await close(later)).closedWeeks).toEqual([]);
    });
    log.mockRestore();
    expect((await close(later)).closedWeeks).toEqual(["2026-W52", WEEK]);
    expect((await pg.db.select().from(matches).where(eq(matches.id, matchId)))[0]!.completedAt).not.toBeNull();
  });

  it("closes a week that appears after a newer one", async () => {
    await addAccount(1);
    await addWeek(1, 5, "pro");
    await close(MONDAY + 2 * HOUR);
    await addWeek(1, 5, "amateur", 100, "2026-W40");
    expect(await close(MONDAY + 3 * HOUR)).toMatchObject({ closedWeeks: ["2026-W40"], paidPlayers: 1 });
  });

  it("pays older weeks although a new one cannot be closed", async () => {
    await addAccount(1);
    await addWeek(1, 5, "amateur", 100, "2026-W52");
    await pg.db.insert(rankedClosedWeeks).values({ weekId: "2026-W52", players: 1 });
    await pg.db.insert(rankedWeekResults).values({ weekId: "2026-W52", playerId: uuid(1), place: 1, weeklyScore: 100, matchesFinished: 5, division: "amateur", tickets: 2 });
    await addWeek(1, 4, "pro");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await pg.db.execute(sql`CREATE FUNCTION fail_week() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE foreign_key_violation; END $$`);
    await pg.db.execute(sql`CREATE TRIGGER fail_week BEFORE INSERT ON ranked_week_results FOR EACH ROW EXECUTE FUNCTION fail_week()`);
    try {
      expect(await close(MONDAY + 2 * HOUR)).toEqual({ closedWeeks: [], paidPlayers: 1, failedPayments: 0 });
    } finally {
      await pg.db.execute(sql`DROP TRIGGER fail_week ON ranked_week_results`);
      await pg.db.execute(sql`DROP FUNCTION fail_week`);
      log.mockRestore();
    }
    expect((await close(MONDAY + 2 * HOUR)).closedWeeks).toEqual([WEEK]);
  });

  it("tells about a week and shows its badge only after the tickets, and never skips one", async () => {
    await addAccount(1);
    await pg.db.insert(rankedPlayers).values({ playerId: uuid(1), rating: 900, division: "amateur", bestDivision: "pro", matchesFinished: 9 });
    await pg.db.execute(sql`INSERT INTO matches (id, player_id, mode, ranked_week, started_at, last_activity_at, completed_at, state) VALUES ('m', ${uuid(1)}, 'ranked', ${WEEK}, now(), now(), now(), '{}')`);
    for (const [weekId, tickets] of [["2026-W51", 0], ["2026-W52", 5], [WEEK, 0]] as const) {
      await pg.db.insert(rankedClosedWeeks).values({ weekId, players: 1 });
      await pg.db.insert(rankedWeekResults).values({ weekId, playerId: uuid(1), place: 1, weeklyScore: 1, matchesFinished: 5, division: "pro", tickets });
    }
    const badges = async () => (await loadAccountProfile(pg.db, uuid(1), clock)).ranked!.badges;
    expect(await loadRankedNews(pg.db, uuid(1))).toMatchObject({ latest: { weekId: "2026-W51" }, totalTickets: 0 });
    expect(await badges()).toEqual([]);
    await close(MONDAY + 2 * HOUR);
    await markRankedNewsSeen(pg.db, uuid(1), "2026-W51");
    expect(await loadRankedNews(pg.db, uuid(1))).toMatchObject({ latest: { weekId: WEEK }, rewardedWeeks: 1, totalTickets: 5 });
    expect(await badges()).toEqual([{ division: "pro", weeks: 1 }]);
  });

  it("removes a deleted player's result and leaves the places of the others", async () => {
    for (const n of [1, 2, 3]) {
      await addAccount(n);
      await addWeek(n, 5, "pro");
    }
    await close(MONDAY + 2 * HOUR);
    await pg.db.delete(authUsers).where(eq(authUsers.id, "user-1"));
    expect((await results()).map((r) => [r.playerId, r.place])).toEqual([[uuid(2), 2], [uuid(3), 3]]);
  });

  it("shows the badges of rewarded weeks on the profile", async () => {
    const id = await addAccount(1);
    for (const [weekId, count, division] of [["2026-W50", 5, "pro"], ["2026-W51", 6, "pro"], ["2026-W52", 4, "world_class"], [WEEK, 5, "amateur"]] as const) {
      await addWeek(1, count, division, 100, weekId);
    }
    await pg.db.insert(rankedPlayers).values({ playerId: id, rating: 900, division: "amateur", bestDivision: "pro", matchesFinished: 20 });
    await pg.db.execute(sql`INSERT INTO matches (id, player_id, mode, ranked_week, started_at, last_activity_at, completed_at, state) VALUES ('m', ${id}, 'ranked', ${WEEK}, now(), now(), now(), '{}')`);
    await close(MONDAY + 2 * HOUR);
    const badges = (await loadAccountProfile(pg.db, id, clock)).ranked!.badges;
    expect([...badges].sort((a, b) => b.weeks - a.weeks)).toEqual([{ division: "pro", weeks: 2 }, { division: "amateur", weeks: 1 }]);
    expect(await pg.db.select().from(matches).where(and(eq(matches.playerId, id), eq(matches.id, "m")))).toHaveLength(1);
  });
});
