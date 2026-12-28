import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { and, eq, inArray } from "drizzle-orm";
import {
  answerPickCounts,
  closeDb,
  getDb,
  matches,
  missingAnswerReports,
  players,
  wallets,
  type ShoozDb,
} from "./index";
import {
  rowToStoredMatch,
  storedMatchToRow,
} from "@/server/trivia/pgTriviaStore";
import {
  getMatchLastActivityMs,
  type LocalPersistedState,
  type StoredServerMatch,
  type StoredServerMissingAnswerReport,
} from "@/server/trivia/serverTriviaService";
import {
  parsePersistedWalletFile,
  type StoredWallet,
} from "@/server/wallet/walletStore";

export interface ImportLocalOptions {
  readonly walletsFilePath?: string;
  readonly stateFilePath?: string;
  readonly dryRun?: boolean;
  readonly db?: ShoozDb;
}

export interface ImportLocalResult {
  readonly dryRun: boolean;
  readonly playersInserted: number;
  readonly playersSkipped: number;
  readonly walletsInserted: number;
  readonly walletsSkipped: number;
  readonly matchesInserted: number;
  readonly matchesUpdated: number;
  readonly matchesSkipped: number;
  readonly pickCountsInserted: number;
  readonly pickCountsUpdated: number;
  readonly pickCountsSkipped: number;
  readonly reportsInserted: number;
  readonly reportsSkipped: number;
}

interface ParsedLocalSnapshot {
  readonly walletsByPlayerId: ReadonlyMap<string, StoredWallet>;
  readonly matchesById: ReadonlyMap<string, StoredServerMatch>;
  readonly pickCounts: readonly {
    readonly promptId: string;
    readonly normalizedCanonical: string;
    readonly count: number;
  }[];
  readonly reports: readonly StoredServerMissingAnswerReport[];
}

function readOptionalFileUtf8(filePath: string): string | null {
  try {
    return readFileSync(filePath, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

function readLocalSnapshot(
  walletsFilePath: string,
  stateFilePath: string
): ParsedLocalSnapshot {
  const walletsByPlayerId = new Map<string, StoredWallet>();
  const rawWallets = readOptionalFileUtf8(walletsFilePath);
  if (rawWallets !== null) {
    const parsed = parsePersistedWalletFile(rawWallets);
    for (const [rawId, wallet] of Object.entries(parsed.wallets)) {
      const playerId = rawId.trim().toLowerCase();
      if (playerId.length > 0) {
        walletsByPlayerId.set(playerId, wallet);
      }
    }
  }

  const matchesById = new Map<string, StoredServerMatch>();
  const pickCountMap = new Map<
    string,
    {
      readonly promptId: string;
      readonly normalizedCanonical: string;
      readonly count: number;
    }
  >();
  const reportsById = new Map<string, StoredServerMissingAnswerReport>();

  const rawState = readOptionalFileUtf8(stateFilePath);
  if (rawState !== null) {
    const parsed = JSON.parse(rawState) as Partial<LocalPersistedState>;
    if (parsed.matches && typeof parsed.matches === "object") {
      for (const [id, rawMatch] of Object.entries(parsed.matches)) {
        if (!rawMatch || typeof rawMatch !== "object" || rawMatch.matchId !== id) {
          continue;
        }
        const normalized: StoredServerMatch = {
          ...rawMatch,
          clientId: rawMatch.clientId ? rawMatch.clientId.toLowerCase() : null,
          playerSubmittedAnswer:
            rawMatch.playerSubmittedAnswer ??
            (Array.isArray(rawMatch.results)
              ? rawMatch.results.some((r) => !r.timedOut)
              : false),
        };
        matchesById.set(id, normalized);
      }
    }

    if (parsed.pickCounts && typeof parsed.pickCounts === "object") {
      for (const [key, value] of Object.entries(parsed.pickCounts)) {
        const sep = key.indexOf("::");
        if (
          sep <= 0 ||
          typeof value !== "number" ||
          !Number.isFinite(value) ||
          value < 0
        ) {
          continue;
        }
        const promptId = key.slice(0, sep);
        const normalizedCanonical = key.slice(sep + 2);
        if (!normalizedCanonical) continue;
        pickCountMap.set(key, {
          promptId,
          normalizedCanonical,
          count: Math.floor(value),
        });
      }
    }

    if (Array.isArray(parsed.reports)) {
      for (const report of parsed.reports) {
        if (
          report &&
          typeof report === "object" &&
          typeof report.id === "string" &&
          report.id.length > 0 &&
          typeof report.matchId === "string" &&
          typeof report.promptId === "string" &&
          typeof report.submittedAnswer === "string"
        ) {
          reportsById.set(report.id, {
            id: report.id,
            matchId: report.matchId,
            promptId: report.promptId,
            submittedAnswer: report.submittedAnswer,
            note: typeof report.note === "string" ? report.note : "",
            createdAtIso:
              typeof report.createdAtIso === "string"
                ? report.createdAtIso
                : new Date().toISOString(),
          });
        }
      }
    }
  }

  return {
    walletsByPlayerId,
    matchesById,
    pickCounts: [...pickCountMap.values()],
    reports: [...reportsById.values()],
  };
}

/** Strict comparison so equal matches are skipped (idempotent) and newer DB progress is preserved. */
function isStrictlyMoreAdvancedMatch(
  candidate: StoredServerMatch,
  existing: StoredServerMatch
): boolean {
  if (Boolean(candidate.completedAtIso) !== Boolean(existing.completedAtIso)) {
    return Boolean(candidate.completedAtIso);
  }
  if (
    candidate.completedAtIso &&
    existing.completedAtIso &&
    Boolean(candidate.coinsPending) !== Boolean(existing.coinsPending)
  ) {
    return !candidate.coinsPending;
  }
  if (candidate.results.length !== existing.results.length) {
    return candidate.results.length > existing.results.length;
  }
  if (candidate.currentPromptIndex !== existing.currentPromptIndex) {
    return candidate.currentPromptIndex > existing.currentPromptIndex;
  }
  if (candidate.hintUsed !== existing.hintUsed) {
    return candidate.hintUsed;
  }
  if (candidate.rarityUpgradeUsed !== existing.rarityUpgradeUsed) {
    return candidate.rarityUpgradeUsed;
  }
  return getMatchLastActivityMs(candidate) > getMatchLastActivityMs(existing);
}

/**
 * Copies local JSON files (`.data/wallets.json` and `.data/local-state.json`)
 * into PostgreSQL inside one transaction. Source files are never modified,
 * repeated runs are no-ops, and newer database records are never overwritten.
 */
export async function importLocalToDatabase(
  options: ImportLocalOptions = {}
): Promise<ImportLocalResult> {
  const db = options.db ?? getDb();
  if (!db) {
    throw new Error(
      "DATABASE_URL is not configured. Set DATABASE_URL to import local data."
    );
  }

  const walletsFilePath =
    options.walletsFilePath ?? join(process.cwd(), ".data", "wallets.json");
  const stateFilePath =
    options.stateFilePath ?? join(process.cwd(), ".data", "local-state.json");
  const dryRun = options.dryRun === true;

  const snapshot = readLocalSnapshot(walletsFilePath, stateFilePath);

  const allPlayerIds = new Set<string>();
  for (const playerId of snapshot.walletsByPlayerId.keys()) {
    allPlayerIds.add(playerId);
  }
  for (const match of snapshot.matchesById.values()) {
    if (match.clientId) {
      allPlayerIds.add(match.clientId.toLowerCase());
    }
  }

  const runImport = async (
    executor: Pick<ShoozDb, "select" | "insert" | "update">
  ): Promise<ImportLocalResult> => {
    let playersInserted = 0;
    let playersSkipped = 0;
    let walletsInserted = 0;
    let walletsSkipped = 0;
    let matchesInserted = 0;
    let matchesUpdated = 0;
    let matchesSkipped = 0;
    let pickCountsInserted = 0;
    let pickCountsUpdated = 0;
    let pickCountsSkipped = 0;
    let reportsInserted = 0;
    let reportsSkipped = 0;

    // 1. Players
    const playerIdList = [...allPlayerIds];
    const existingPlayers =
      playerIdList.length > 0
        ? new Set(
            (
              await executor
                .select({ id: players.id })
                .from(players)
                .where(inArray(players.id, playerIdList))
            ).map((row) => row.id)
          )
        : new Set<string>();

    const playersToInsert = playerIdList.filter((id) => !existingPlayers.has(id));
    playersInserted = playersToInsert.length;
    playersSkipped = playerIdList.length - playersToInsert.length;
    if (!dryRun && playersToInsert.length > 0) {
      await executor
        .insert(players)
        .values(playersToInsert.map((id) => ({ id })))
        .onConflictDoNothing({ target: players.id });
    }

    // 2. Wallets — never overwrite an existing wallet row because DB data may be newer.
    const walletPlayerIds = [...snapshot.walletsByPlayerId.keys()];
    const existingWalletPlayerIds =
      walletPlayerIds.length > 0
        ? new Set(
            (
              await executor
                .select({ playerId: wallets.playerId })
                .from(wallets)
                .where(inArray(wallets.playerId, walletPlayerIds))
            ).map((row) => row.playerId)
          )
        : new Set<string>();

    const walletRowsToInsert = [];
    for (const [playerId, wallet] of snapshot.walletsByPlayerId.entries()) {
      if (existingWalletPlayerIds.has(playerId)) {
        walletsSkipped += 1;
        continue;
      }
      walletsInserted += 1;
      walletRowsToInsert.push({
        playerId,
        shoozCoins: wallet.shoozCoins,
        gachaTickets: wallet.gachaTickets,
        jerseyShards: wallet.jerseyShards,
        equippedSkinId: wallet.equippedSkinId,
        ownedSkinIds: [...wallet.ownedSkinIds],
        pityByBanner: wallet.pityByBanner,
        paidMatchIds: [...wallet.paidMatchIds],
        recentRequests: [...wallet.recentRequests],
        importedLegacy: wallet.importedLegacy,
        updatedAt: new Date(),
      });
    }
    if (!dryRun && walletRowsToInsert.length > 0) {
      await executor
        .insert(wallets)
        .values(walletRowsToInsert)
        .onConflictDoNothing({ target: wallets.playerId });
    }

    // 3. Matches — insert missing, update only if file snapshot is strictly ahead of DB,
    //    and never collide with an existing Daily row for the same (player, date).
    const matchList = [...snapshot.matchesById.values()];
    const existingMatchesById = new Map<string, StoredServerMatch>();
    if (matchList.length > 0) {
      const existingMatchRows = await executor
        .select()
        .from(matches)
        .where(
          inArray(
            matches.id,
            matchList.map((m) => m.matchId)
          )
        );
      for (const row of existingMatchRows) {
        existingMatchesById.set(row.id, rowToStoredMatch(row));
      }
    }

    const dailyPlayerIds = [
      ...new Set(
        matchList
          .filter((m) => m.mode === "daily" && m.clientId && m.dailyDateUtc)
          .map((m) => m.clientId!.toLowerCase())
      ),
    ];
    const existingDailyKeys = new Set<string>();
    if (dailyPlayerIds.length > 0) {
      const dailyRows = await executor
        .select({
          playerId: matches.playerId,
          dailyDateUtc: matches.dailyDateUtc,
        })
        .from(matches)
        .where(
          and(
            eq(matches.mode, "daily"),
            inArray(matches.playerId, dailyPlayerIds)
          )
        );
      for (const row of dailyRows) {
        if (row.playerId && row.dailyDateUtc) {
          existingDailyKeys.add(`${row.playerId}::${row.dailyDateUtc}`);
        }
      }
    }

    for (const candidate of matchList) {
      const existing = existingMatchesById.get(candidate.matchId);
      if (existing) {
        if (isStrictlyMoreAdvancedMatch(candidate, existing)) {
          matchesUpdated += 1;
          if (!dryRun) {
            const row = storedMatchToRow(candidate);
            await executor
              .update(matches)
              .set({
                mode: row.mode,
                dailyDateUtc: row.dailyDateUtc,
                startedAt: row.startedAt,
                lastActivityAt: row.lastActivityAt,
                completedAt: row.completedAt,
                baseScore: row.baseScore,
                totalScore: row.totalScore,
                leftEarly: row.leftEarly,
                coinsPending: row.coinsPending,
                allPromptsAnswered: row.allPromptsAnswered,
                correctCount: row.correctCount,
                state: row.state,
              })
              .where(eq(matches.id, row.id));
          }
        } else {
          matchesSkipped += 1;
        }
        continue;
      }

      const dailyKey =
        candidate.mode === "daily" && candidate.clientId && candidate.dailyDateUtc
          ? `${candidate.clientId.toLowerCase()}::${candidate.dailyDateUtc}`
          : null;
      if (dailyKey && existingDailyKeys.has(dailyKey)) {
        matchesSkipped += 1;
        continue;
      }

      matchesInserted += 1;
      if (dailyKey) {
        existingDailyKeys.add(dailyKey);
      }
      if (!dryRun) {
        await executor
          .insert(matches)
          .values(storedMatchToRow(candidate))
          .onConflictDoNothing();
      }
    }

    // 4. Answer pick counts — insert missing, raise only when file count exceeds DB count.
    if (snapshot.pickCounts.length > 0) {
      const uniquePromptIds = [
        ...new Set(snapshot.pickCounts.map((entry) => entry.promptId)),
      ];
      const existingPickRows = await executor
        .select()
        .from(answerPickCounts)
        .where(inArray(answerPickCounts.promptId, uniquePromptIds));
      const existingPickMap = new Map<string, number>();
      for (const row of existingPickRows) {
        existingPickMap.set(
          `${row.promptId}::${row.normalizedCanonical}`,
          row.count
        );
      }

      for (const entry of snapshot.pickCounts) {
        const key = `${entry.promptId}::${entry.normalizedCanonical}`;
        const existingCount = existingPickMap.get(key);
        if (existingCount === undefined) {
          pickCountsInserted += 1;
          if (!dryRun) {
            await executor
              .insert(answerPickCounts)
              .values({
                promptId: entry.promptId,
                normalizedCanonical: entry.normalizedCanonical,
                count: entry.count,
                updatedAt: new Date(),
              })
              .onConflictDoNothing();
          }
        } else if (entry.count > existingCount) {
          pickCountsUpdated += 1;
          if (!dryRun) {
            await executor
              .update(answerPickCounts)
              .set({ count: entry.count, updatedAt: new Date() })
              .where(
                and(
                  eq(answerPickCounts.promptId, entry.promptId),
                  eq(
                    answerPickCounts.normalizedCanonical,
                    entry.normalizedCanonical
                  )
                )
              );
          }
        } else {
          pickCountsSkipped += 1;
        }
      }
    }

    // 5. Missing answer reports — insert missing only.
    if (snapshot.reports.length > 0) {
      const existingReportIds = new Set(
        (
          await executor
            .select({ id: missingAnswerReports.id })
            .from(missingAnswerReports)
            .where(
              inArray(
                missingAnswerReports.id,
                snapshot.reports.map((r) => r.id)
              )
            )
        ).map((row) => row.id)
      );

      const reportsToInsert = snapshot.reports.filter(
        (report) => !existingReportIds.has(report.id)
      );
      reportsInserted = reportsToInsert.length;
      reportsSkipped = snapshot.reports.length - reportsToInsert.length;

      if (!dryRun && reportsToInsert.length > 0) {
        await executor
          .insert(missingAnswerReports)
          .values(
            reportsToInsert.map((report) => {
              const createdMs = Date.parse(report.createdAtIso);
              return {
                id: report.id,
                matchId: report.matchId,
                promptId: report.promptId,
                submittedAnswer: report.submittedAnswer,
                note: report.note,
                createdAt: new Date(
                  Number.isFinite(createdMs) ? createdMs : Date.now()
                ),
              };
            })
          )
          .onConflictDoNothing({ target: missingAnswerReports.id });
      }
    }

    return {
      dryRun,
      playersInserted,
      playersSkipped,
      walletsInserted,
      walletsSkipped,
      matchesInserted,
      matchesUpdated,
      matchesSkipped,
      pickCountsInserted,
      pickCountsUpdated,
      pickCountsSkipped,
      reportsInserted,
      reportsSkipped,
    };
  };

  if (dryRun) {
    return await runImport(db);
  }
  return await db.transaction(async (tx) => await runImport(tx));
}

/** Formats counts only — never includes player, match, prompt, or report IDs. */
export function formatImportLocalSummary(result: ImportLocalResult): string {
  const prefix = result.dryRun
    ? "Dry run (no changes written)"
    : "Imported local data into PostgreSQL";
  return (
    `${prefix}: ` +
    `players +${result.playersInserted} (${result.playersSkipped} skipped), ` +
    `wallets +${result.walletsInserted} (${result.walletsSkipped} skipped), ` +
    `matches +${result.matchesInserted} / ~${result.matchesUpdated} updated (${result.matchesSkipped} skipped), ` +
    `pickCounts +${result.pickCountsInserted} / ~${result.pickCountsUpdated} updated (${result.pickCountsSkipped} skipped), ` +
    `reports +${result.reportsInserted} (${result.reportsSkipped} skipped).`
  );
}

export function parseImportLocalArgs(argv: readonly string[]): ImportLocalOptions {
  let walletsFilePath: string | undefined;
  let stateFilePath: string | undefined;
  let dryRun = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--wallets" && argv[i + 1]) {
      walletsFilePath = argv[i + 1];
      i += 1;
    } else if (arg === "--state" && argv[i + 1]) {
      stateFilePath = argv[i + 1];
      i += 1;
    } else {
      throw new Error(
        `Unknown argument "${arg}". Usage: pnpm db:import-local [--wallets <path>] [--state <path>] [--dry-run]`
      );
    }
  }

  return { walletsFilePath, stateFilePath, dryRun };
}

export async function runImportLocalCli(
  argv: readonly string[] = process.argv.slice(2)
): Promise<void> {
  try {
    const options = parseImportLocalArgs(argv);
    const result = await importLocalToDatabase(options);
    console.log(formatImportLocalSummary(result));
  } finally {
    await closeDb();
  }
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === process.argv[1];

if (isDirectExecution) {
  runImportLocalCli().catch((error: unknown) => {
    console.error(
      "Failed to import local data:",
      error instanceof Error ? error.message : "Unexpected error"
    );
    process.exitCode = 1;
  });
}
