import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as profileRoute } from "@/app/api/account/profile/route";
import type { GameMode, GoalOutcome } from "@/contracts/game";
import { authUsers, closeDb, matches, players, type NewMatchRow } from "@/db";
import { resetAuthForTesting } from "@/server/auth";
import { countDailyStreak, loadAccountProfile, loadDailyStreak } from "@/server/identity";
import { acquireTestPgDatabase, type TestPgHandle } from "../../helpers/pgTestDb";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() ?? "";
const describePg = TEST_DATABASE_URL ? describe : describe.skip;

describe("counting a Daily streak", () => {
  it("runs over month ends, starts again after a gap and keeps the best", () => {
    expect(countDailyStreak([])).toEqual({ currentStreak: 0, bestStreak: 0, lastCompletedDateUtc: null });
    expect(countDailyStreak(["2026-11-29", "2026-11-30", "2026-12-01", "2026-12-03", "2026-12-04"])).toEqual({
      currentStreak: 2, bestStreak: 3, lastCompletedDateUtc: "2026-12-04",
    });
  });
});

describePg("PB10 step 7: numbers of the profile", () => {
  let pg: TestPgHandle;
  const NOW = Date.parse("2026-12-28T12:00:00.000Z");

  beforeAll(async () => { pg = await acquireTestPgDatabase(TEST_DATABASE_URL); });
  beforeEach(async () => {
    await pg.truncateAll();
    resetAuthForTesting();
    await closeDb();
    vi.stubEnv("DATABASE_URL", TEST_DATABASE_URL);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await closeDb();
  });
  afterAll(async () => { await pg.close(); });

  async function addPlayer(name: string): Promise<string> {
    const id = randomUUID(), userId = randomUUID();
    await pg.db.insert(authUsers).values({ id: userId, name: "", email: `${userId}@example.test` });
    await pg.db.insert(players).values({ id, userId, displayName: name, createdAt: new Date("2026-12-01T08:00:00.000Z") });
    return id;
  }
  async function addMatch(playerId: string, mode: GameMode, day: string, options: {
    readonly score?: number; readonly outcomes?: readonly GoalOutcome[]; readonly leftEarly?: boolean;
    readonly forfeited?: boolean; readonly unfinished?: boolean;
  } = {}): Promise<void> {
    const at = new Date(`${day}T10:00:00.000Z`);
    await pg.db.insert(matches).values({
      id: randomUUID(), playerId, mode, dailyDateUtc: mode === "daily" ? day : null,
      startedAt: at, lastActivityAt: at, completedAt: options.unfinished ? null : at,
      totalScore: options.score ?? 0, leftEarly: options.leftEarly ?? false,
      state: {
        summary: options.unfinished ? null : {
          results: (options.outcomes ?? []).map((outcome) => ({ outcome })),
          ...(options.forfeited ? { forfeitedWithoutAnswers: true } : {}),
        },
      },
    } as unknown as NewMatchRow);
  }

  it("counts only this player's finished matches", async () => {
    const me = await addPlayer("Nutmeg_77"), other = await addPlayer("Volley123");
    await addMatch(me, "daily", "2026-12-25", { score: 300, outcomes: ["tap_in", "miss"] });
    await addMatch(me, "daily", "2026-12-26", { score: 500, outcomes: ["screamer", "tap_in"] });
    await addMatch(me, "daily", "2026-12-27", { score: 100, outcomes: ["inside_box"] });
    await addMatch(me, "daily", "2026-12-28", { unfinished: true });
    await addMatch(me, "casual", "2026-12-20", { score: 412, outcomes: ["half_field"] });
    await addMatch(me, "casual", "2026-12-21", { score: 900, outcomes: ["half_field"], leftEarly: true });
    await addMatch(other, "casual", "2026-12-21", { score: 3000, outcomes: ["screamer"] });
    await addMatch(other, "daily", "2026-12-24", { score: 9 });

    expect(await loadAccountProfile(pg.db, me, NOW)).toEqual({
      playingSinceIso: "2026-12-01T08:00:00.000Z",
      streak: { current: 3, best: 3 },
      matchesPlayed: 4,
      bestDailyScore: 500,
      bestCasualScore: 412,
      goals: { tap_in: 2, inside_box: 1, outside_box: 0, screamer: 1, half_field: 1 },
      ranked: null,
    });
    // Two days later the streak is over, the best one stays.
    expect((await loadAccountProfile(pg.db, me, NOW + 86_400_000)).streak).toEqual({ current: 0, best: 3 });
  });

  it("a Daily without a single answer breaks the streak", async () => {
    const me = await addPlayer("Nutmeg_77");
    await addMatch(me, "daily", "2026-12-25");
    await addMatch(me, "daily", "2026-12-26", { forfeited: true });
    await addMatch(me, "daily", "2026-12-27");
    expect(await loadDailyStreak(pg.db, me)).toEqual({ currentStreak: 1, bestStreak: 1, lastCompletedDateUtc: "2026-12-27" });
  });

  it("a new player gets zeros, a guest gets nothing", async () => {
    const me = await addPlayer("Nutmeg_77");
    expect(await loadAccountProfile(pg.db, me, NOW)).toMatchObject({ streak: { current: 0, best: 0 }, matchesPlayed: 0, bestDailyScore: null });
    const response = await profileRoute(new NextRequest("http://localhost:3000/api/account/profile", { headers: { "x-shooz-client-id": randomUUID() } }));
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: { code: "SIGN_IN_NEEDED" } });
  });
});
