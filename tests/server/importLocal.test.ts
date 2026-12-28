// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { GACHA_ECONOMY } from "@/contracts/gacha";
import {
  answerPickCounts,
  matches,
  missingAnswerReports,
  players,
  wallets,
  type FootballKrillionDb,
} from "@/db";
import {
  formatImportLocalSummary,
  importLocalToDatabase,
} from "@/db/importLocal";
import { createPgTriviaStore } from "@/server/trivia/pgTriviaStore";
import type { StoredServerMatch } from "@/server/trivia/serverTriviaService";
import { createPgWalletStore } from "@/server/wallet/pgWalletStore";
import { acquireTestPgDatabase, type TestPgHandle } from "../helpers/pgTestDb";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() || "";
const describePg = TEST_DATABASE_URL.length === 0 ? describe.skip : describe;

describePg("importLocalToDatabase (pnpm db:import-local)", () => {
  let pgHandle: TestPgHandle;
  let db: FootballKrillionDb;
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "fk-import-local-"));
    tempDirs.push(dir);
    return dir;
  }

  beforeAll(async () => {
    pgHandle = await acquireTestPgDatabase(TEST_DATABASE_URL);
    db = pgHandle.db;
  });

  afterAll(async () => {
    await pgHandle.close();
  });

  beforeEach(async () => {
    await pgHandle.truncateAll();
  });

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("imports local JSON files in one transaction, leaves files untouched, is idempotent on repeat, preserves newer DB rows, supports dry-run, and prints counts only", async () => {
    const dir = makeTempDir();
    const walletsPath = join(dir, "wallets.json");
    const statePath = join(dir, "local-state.json");

    const playerA = randomUUID();
    const playerB = randomUUID();
    const matchIdA = `fk-daily-${randomUUID()}`;
    const matchIdB = `fk-casual-${randomUUID()}`;
    const reportId = `rpt-${randomUUID()}`;
    const startedIso = "2026-12-27T10:00:00.000Z";
    const completedIso = "2026-12-27T10:05:00.000Z";

    const matchA: StoredServerMatch = {
      matchId: matchIdA,
      clientId: playerA,
      mode: "daily",
      theme: "matchday",
      equippedSkinId: GACHA_ECONOMY.starterSkinId,
      skinBonusActive: false,
      promptIds: ["prompt-1"],
      currentPromptIndex: 0,
      promptStartedAtMs: Date.parse(startedIso),
      previewEndsAtMs: Date.parse(startedIso) + 3_000,
      answerDeadlineMs: Date.parse(startedIso) + 28_000,
      answerDurationMs: 25_000,
      hintUsed: false,
      rarityUpgradeUsed: false,
      animationSelector: { lastVariant: null, lastAnimationByOutcome: {} },
      results: [],
      baseScore: 0,
      skinBonusScore: 0,
      totalScore: 0,
      dailyDateUtc: "2026-12-27",
      startedAtIso: startedIso,
      completedAtIso: null,
      summary: null,
    };

    const matchB: StoredServerMatch = {
      ...matchA,
      matchId: matchIdB,
      clientId: playerB,
      mode: "casual",
      skinBonusActive: true,
      dailyDateUtc: null,
      completedAtIso: completedIso,
      baseScore: 100,
      totalScore: 100,
      summary: {
        matchId: matchIdB,
        mode: "casual",
        totalPrompts: 1,
        correctCount: 1,
        baseScore: 100,
        skinBonusScore: 0,
        totalScore: 100,
        maxBaseScore: 100,
        skinBonusActive: true,
        equippedSkinId: GACHA_ECONOMY.starterSkinId,
        krillCoinsEarned: 30,
        gachaTicketsEarned: 0,
        results: [],
        dailyDateUtc: null,
        completedAtIso: completedIso,
      },
    };

    const walletsJson = JSON.stringify(
      {
        version: 1,
        wallets: {
          [playerA]: {
            krillCoins: 450,
            gachaTickets: 2,
            jerseyShards: 30,
            ownedSkinIds: [GACHA_ECONOMY.starterSkinId, "skin-gorilla"],
            equippedSkinId: "skin-gorilla",
            pityByBanner: {},
            importedLegacy: false,
            paidMatchIds: ["m-paid-1"],
            recentRequests: [],
          },
        },
      },
      null,
      2
    );

    const stateJson = JSON.stringify(
      {
        matches: {
          [matchIdA]: matchA,
          [matchIdB]: matchB,
        },
        pickCounts: {
          "prompt-1::lionel messi": 42,
        },
        reports: [
          {
            id: reportId,
            matchId: matchIdB,
            promptId: "prompt-1",
            submittedAnswer: "Diego Maradona",
            note: "Should count",
            createdAtIso: completedIso,
          },
        ],
      },
      null,
      2
    );

    writeFileSync(walletsPath, walletsJson, "utf-8");
    writeFileSync(statePath, stateJson, "utf-8");

    // 1. Dry-run: reports counts without writing anything to PostgreSQL.
    const dryResult = await importLocalToDatabase({
      db,
      walletsFilePath: walletsPath,
      stateFilePath: statePath,
      dryRun: true,
    });
    expect(dryResult).toMatchObject({
      dryRun: true,
      playersInserted: 2,
      playersSkipped: 0,
      walletsInserted: 1,
      walletsSkipped: 0,
      matchesInserted: 2,
      matchesUpdated: 0,
      matchesSkipped: 0,
      pickCountsInserted: 1,
      pickCountsUpdated: 0,
      pickCountsSkipped: 0,
      reportsInserted: 1,
      reportsSkipped: 0,
    });
    expect(await db.select().from(players)).toHaveLength(0);
    expect(await db.select().from(wallets)).toHaveLength(0);
    expect(await db.select().from(matches)).toHaveLength(0);

    // Summary string must print counts only — never any IDs.
    const summaryText = formatImportLocalSummary(dryResult);
    for (const forbidden of [playerA, playerB, matchIdA, matchIdB, reportId, "prompt-1", "lionel messi"]) {
      expect(summaryText).not.toContain(forbidden);
    }

    // 2. First real import: writes everything atomically.
    const first = await importLocalToDatabase({
      db,
      walletsFilePath: walletsPath,
      stateFilePath: statePath,
    });
    expect(first).toMatchObject({
      dryRun: false,
      playersInserted: 2,
      walletsInserted: 1,
      matchesInserted: 2,
      matchesUpdated: 0,
      pickCountsInserted: 1,
      pickCountsUpdated: 0,
      reportsInserted: 1,
    });

    // Source files must remain byte-for-byte unchanged.
    expect(readFileSync(walletsPath, "utf-8")).toBe(walletsJson);
    expect(readFileSync(statePath, "utf-8")).toBe(stateJson);

    // 3. Second real import: changes nothing!
    const second = await importLocalToDatabase({
      db,
      walletsFilePath: walletsPath,
      stateFilePath: statePath,
    });
    expect(second).toMatchObject({
      playersInserted: 0,
      playersSkipped: 2,
      walletsInserted: 0,
      walletsSkipped: 1,
      matchesInserted: 0,
      matchesUpdated: 0,
      matchesSkipped: 2,
      pickCountsInserted: 0,
      pickCountsUpdated: 0,
      pickCountsSkipped: 1,
      reportsInserted: 0,
      reportsSkipped: 1,
    });

    // 4. Advance DB data (newer wallet coins, completed matchA, higher pick count) and re-run import:
    //    must NEVER overwrite newer DB data!
    const pgWallet = createPgWalletStore({ db });
    const pgTrivia = createPgTriviaStore({ db });
    await pgWallet.updateWallet(playerA, (cur) => ({
      wallet: { ...cur!, krillCoins: 999 },
      value: null,
      changed: true,
    }));
    await pgTrivia.saveMatch({
      ...matchA,
      completedAtIso: completedIso,
      baseScore: 75,
      totalScore: 75,
      summary: {
        ...matchB.summary!,
        matchId: matchIdA,
        mode: "daily",
        baseScore: 75,
        totalScore: 75,
      },
    });
    await pgTrivia.incrementPickCount("prompt-1", "lionel messi", 42);

    const third = await importLocalToDatabase({
      db,
      walletsFilePath: walletsPath,
      stateFilePath: statePath,
    });
    expect(third).toMatchObject({
      walletsInserted: 0,
      walletsSkipped: 1,
      matchesInserted: 0,
      matchesUpdated: 0,
      matchesSkipped: 2,
      pickCountsInserted: 0,
      pickCountsUpdated: 0,
      pickCountsSkipped: 1,
    });

    expect((await pgWallet.getWallet(playerA))?.krillCoins).toBe(999);
    expect((await pgTrivia.getMatch(matchIdA))?.completedAtIso).toBe(completedIso);
    const [pickRow] = await db
      .select()
      .from(answerPickCounts)
      .where(eq(answerPickCounts.promptId, "prompt-1"));
    expect(pickRow?.count).toBe(43);
    expect(await db.select().from(missingAnswerReports)).toHaveLength(1);
  });
});
