import { and, asc, desc, eq, inArray, isNotNull, isNull, lte, sql } from "drizzle-orm";
import type { DailyStatus } from "@/contracts/repositories";
import { RANKED_RULES } from "@/contracts/ranked";
import type { MatchSummary } from "@/contracts/trivia";
import {
  DB_POOL_DEFAULTS,
  answerPickCounts,
  getDb,
  getPgErrorCode,
  logDbError,
  matches,
  missingAnswerReports,
  players,
  rankedPlayers,
  type ShoozDb,
  type MatchRow,
  type NewMatchRow,
} from "@/db";
import {
  computeWeeklyScore,
  getNextDivision,
  getNextRating,
  isHigherDivision,
} from "@/engine/ranked/ladder";
import {
  getActiveAccountGuard,
  getActiveGuestGuardPlayerId,
} from "@/server/identity";
import { TriviaServiceError, isTriviaServiceError } from "../wallet/serviceError";
import type { PendingCoinMatch } from "../wallet/walletService";
import type {
  CloseOverdueRankedBatchParams,
  CloseOverdueRankedBatchResult,
  ClosedRankedCoinItem,
  CreateRankedMatchTxContext,
  OpenRankedMatchSnapshot,
  RankedFinishTxParams,
  RankedFinishTxResult,
  RankedPromptHistoryEntry,
  RankedStore,
} from "./rankedStore";
import {
  ABANDONED_MATCH_INACTIVITY_MS,
  MAX_STORED_RECENT_MATCHES,
  getMatchLastActivityMs,
  getMatchPayKey,
  type CreateMatchStoreResult,
  type ServerTriviaStore,
  type StoredServerMatch,
  type StoredServerMissingAnswerReport,
} from "./serverTriviaService";

const PG_LOCK_NOT_AVAILABLE = "55P03";

export interface CreatePgTriviaStoreOptions {
  readonly db?: ShoozDb;
  readonly lockTimeoutMs?: number;
  readonly abandonedMatchInactivityMs?: number;
}

type PgExecutor = Pick<
  ShoozDb,
  "select" | "insert" | "update" | "delete" | "execute"
>;

/**
 * Single canonical mapping from StoredServerMatch to the `matches` row so
 * indexed filter/sort columns can never drift from `state` JSONB.
 */
export function storedMatchToRow(match: StoredServerMatch): NewMatchRow {
  const playerId = match.clientId ? match.clientId.toLowerCase() : null;
  const startedMs = Date.parse(match.startedAtIso);
  const startedAt = new Date(Number.isFinite(startedMs) ? startedMs : Date.now());
  const lastActivityMs = getMatchLastActivityMs(match);
  const lastActivityAt = new Date(
    Number.isFinite(lastActivityMs) && lastActivityMs > 0
      ? lastActivityMs
      : startedAt.getTime()
  );
  const completedMs = match.completedAtIso ? Date.parse(match.completedAtIso) : NaN;
  const completedAt = Number.isFinite(completedMs) ? new Date(completedMs) : null;
  const leftEarly = Boolean(match.leftEarly);
  const coinsPending = Boolean(match.coinsPending);
  const allPromptsAnswered =
    match.promptIds.length > 0 && match.results.length >= match.promptIds.length;

  // Player identity lives solely on `matches.player_id`, never inside JSONB state.
  const stateWithoutPlayer: StoredServerMatch = {
    ...match,
    clientId: null,
    ...(leftEarly ? { leftEarly: true } : { leftEarly: undefined }),
    ...(coinsPending ? { coinsPending: true } : { coinsPending: undefined }),
  };

  return {
    id: match.matchId,
    playerId,
    mode: match.mode,
    dailyDateUtc: match.dailyDateUtc,
    startedAt,
    lastActivityAt,
    completedAt,
    baseScore: match.baseScore,
    totalScore: match.totalScore,
    leftEarly,
    coinsPending,
    allPromptsAnswered,
    rankedWeek: match.rankedWeek ?? null,
    rankedRatingBefore: match.rankedRatingBefore ?? null,
    rankedRatingAfter: match.rankedRatingAfter ?? null,
    state: stateWithoutPlayer,
  };
}

export function rowToStoredMatch(row: MatchRow): StoredServerMatch {
  return {
    ...row.state,
    matchId: row.id,
    clientId: row.playerId,
    mode: row.mode,
    dailyDateUtc: row.dailyDateUtc,
    baseScore: row.baseScore,
    totalScore: row.totalScore,
    coinsPending: row.coinsPending,
    leftEarly: row.leftEarly,
    rankedWeek: row.rankedWeek,
    rankedRatingBefore: row.rankedRatingBefore,
    rankedRatingAfter: row.rankedRatingAfter,
  };
}

function mapPgTriviaError(error: unknown): never {
  if (isTriviaServiceError(error)) {
    throw error;
  }
  if (getPgErrorCode(error) === PG_LOCK_NOT_AVAILABLE) {
    // Not a 409: the match screen takes any 4xx as a final refusal and would not send the answer again.
    throw new TriviaServiceError(
      503,
      "MATCH_BUSY",
      "Match is busy. Please try again."
    );
  }
  logDbError("match storage", error);
  throw new TriviaServiceError(
    503,
    "DATABASE_UNAVAILABLE",
    "Database is temporarily unavailable."
  );
}

function guestMovedError(): TriviaServiceError {
  return new TriviaServiceError(
    409,
    "GUEST_MOVED",
    "This device's progress has been moved to an account. Please sign in or start a new guest session."
  );
}

function accountGoneError(): TriviaServiceError {
  return new TriviaServiceError(
    401,
    "SIGN_IN_AGAIN",
    "Your session is no longer active. Please sign in again."
  );
}

async function assertAccountOwnedInTx(
  executor: PgExecutor,
  playerId: string,
  userId: string
): Promise<void> {
  const [lockedPlayer] = await executor
    .select({ userId: players.userId })
    .from(players)
    .where(eq(players.id, playerId))
    .for("update");
  if (!lockedPlayer || lockedPlayer.userId !== userId) {
    throw accountGoneError();
  }
}

async function assertGuestUnclaimedInTx(
  executor: PgExecutor,
  playerId: string
): Promise<void> {
  if (getActiveGuestGuardPlayerId() !== playerId) return;
  const [lockedPlayer] = await executor
    .select({ userId: players.userId })
    .from(players)
    .where(eq(players.id, playerId))
    .for("update");
  if (lockedPlayer && lockedPlayer.userId !== null) {
    throw guestMovedError();
  }
}

async function assertGuestUnclaimedRead(
  executor: PgExecutor,
  playerId: string
): Promise<void> {
  if (getActiveGuestGuardPlayerId() !== playerId) return;
  const [row] = await executor
    .select({ userId: players.userId })
    .from(players)
    .where(eq(players.id, playerId))
    .limit(1);
  if (row && row.userId !== null) {
    throw guestMovedError();
  }
}

async function upsertPlayer(executor: PgExecutor, playerId: string): Promise<void> {
  const accountGuard = getActiveAccountGuard();
  if (accountGuard && accountGuard.playerId === playerId) {
    // Accounts never insert a player row on write so concurrent deletion cannot be undone.
    await assertAccountOwnedInTx(executor, playerId, accountGuard.userId);
    const touched = await executor
      .update(players)
      .set({ lastSeenAt: sql`now()` })
      .where(
        and(eq(players.id, playerId), eq(players.userId, accountGuard.userId))
      )
      .returning({ id: players.id });
    if (touched.length === 0) {
      throw accountGoneError();
    }
    return;
  }
  if (getActiveGuestGuardPlayerId() === playerId) {
    await assertGuestUnclaimedInTx(executor, playerId);
    const upserted = await executor
      .insert(players)
      .values({ id: playerId })
      .onConflictDoUpdate({
        target: players.id,
        set: { lastSeenAt: sql`now()` },
        setWhere: isNull(players.userId),
      })
      .returning({ id: players.id });
    if (upserted.length === 0) {
      throw guestMovedError();
    }
    return;
  }
  await executor
    .insert(players)
    .values({ id: playerId })
    .onConflictDoUpdate({
      target: players.id,
      set: { lastSeenAt: sql`now()` },
    });
}

async function upsertMatchRow(
  executor: PgExecutor,
  match: StoredServerMatch
): Promise<void> {
  const row = storedMatchToRow(match);
  if (row.playerId) {
    await upsertPlayer(executor, row.playerId);
  }
  await executor
    .insert(matches)
    .values(row)
    .onConflictDoUpdate({
      target: matches.id,
      set: {
        playerId: row.playerId,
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
        rankedWeek: row.rankedWeek,
        rankedRatingBefore: row.rankedRatingBefore,
        rankedRatingAfter: row.rankedRatingAfter,
        state: row.state,
      },
    });
}

export function createPgTriviaStore(
  options: CreatePgTriviaStoreOptions = {}
): ServerTriviaStore {
  const lockTimeoutMs = Math.max(
    1,
    Math.floor(options.lockTimeoutMs ?? DB_POOL_DEFAULTS.lockTimeoutMs)
  );
  const abandonedMatchInactivityMs = Math.max(
    1,
    Math.floor(
      options.abandonedMatchInactivityMs ?? ABANDONED_MATCH_INACTIVITY_MS
    )
  );

  function requireDb(): ShoozDb {
    const db = options.db ?? getDb();
    if (!db) {
      throw new TriviaServiceError(
        503,
        "DATABASE_UNAVAILABLE",
        "Database is temporarily unavailable."
      );
    }
    return db;
  }

  function buildStoreOnExecutor(
    getExecutor: () => PgExecutor,
    txContext?: {
      readonly matchId: string;
      cachedMatch: StoredServerMatch | null;
      hasCachedMatch: boolean;
    }
  ): ServerTriviaStore {
    const store: ServerTriviaStore = {
      async getMatch(matchId: string): Promise<StoredServerMatch | null> {
        if (txContext && txContext.matchId === matchId && txContext.hasCachedMatch) {
          return txContext.cachedMatch;
        }
        try {
          const guestGuardId = getActiveGuestGuardPlayerId();
          if (guestGuardId) {
            const [joined] = await getExecutor()
              .select({
                match: matches,
                playerUserId: players.userId,
              })
              .from(matches)
              .leftJoin(players, eq(players.id, matches.playerId))
              .where(eq(matches.id, matchId))
              .limit(1);
            if (
              joined &&
              joined.match.playerId === guestGuardId &&
              joined.playerUserId !== null
            ) {
              throw guestMovedError();
            }
            const match = joined ? rowToStoredMatch(joined.match) : null;
            if (txContext && txContext.matchId === matchId) {
              txContext.cachedMatch = match;
              txContext.hasCachedMatch = true;
            }
            return match;
          }
          const [row] = await getExecutor()
            .select()
            .from(matches)
            .where(eq(matches.id, matchId))
            .limit(1);
          const match = row ? rowToStoredMatch(row) : null;
          if (txContext && txContext.matchId === matchId) {
            txContext.cachedMatch = match;
            txContext.hasCachedMatch = true;
          }
          return match;
        } catch (error) {
          mapPgTriviaError(error);
        }
      },

      async saveMatch(match: StoredServerMatch): Promise<void> {
        try {
          if (txContext) {
            await upsertMatchRow(getExecutor(), match);
            if (txContext.matchId === match.matchId) {
              txContext.cachedMatch = match;
              txContext.hasCachedMatch = true;
            }
            return;
          }
          const db = requireDb();
          await db.transaction(async (tx) => {
            await upsertMatchRow(tx, match);
          });
        } catch (error) {
          mapPgTriviaError(error);
        }
      },

      async createMatch(match: StoredServerMatch): Promise<CreateMatchStoreResult> {
        const row = storedMatchToRow(match);
        try {
          const db = requireDb();
          const result = await db.transaction(async (tx): Promise<CreateMatchStoreResult> => {
            await tx.execute(
              sql`SELECT set_config('lock_timeout', ${`${lockTimeoutMs}ms`}, true)`
            );
            if (row.playerId) {
              await upsertPlayer(tx, row.playerId);
            }

            if (row.mode === "daily" && row.playerId && row.dailyDateUtc) {
              const inserted = await tx
                .insert(matches)
                .values(row)
                .onConflictDoNothing()
                .returning({ id: matches.id });

              if (inserted.length === 0) {
                const [existing] = await tx
                  .select({ id: matches.id, state: matches.state })
                  .from(matches)
                  .where(
                    and(
                      eq(matches.mode, "daily"),
                      eq(matches.playerId, row.playerId),
                      eq(matches.dailyDateUtc, row.dailyDateUtc)
                    )
                  )
                  .limit(1);
                if (existing) {
                  return {
                    created: false,
                    existingDaily: {
                      matchId: existing.id,
                      summary: existing.state.summary,
                    },
                  };
                }
                throw new TriviaServiceError(
                  503,
                  "DATABASE_UNAVAILABLE",
                  "Could not resolve Daily match state."
                );
              }
              return { created: true };
            }

            await tx.insert(matches).values(row);
            return { created: true };
          });

          if (result.created) {
            // Delete expired abandoned unfinished matches; keep all completed matches,
            // today's Daily, and matches with every prompt answered (they still owe coins).
            const referenceNowMs = getMatchLastActivityMs(match);
            const cutoff = new Date(referenceNowMs - abandonedMatchInactivityMs);
            const referenceDateUtc = (match.completedAtIso ?? match.startedAtIso).slice(0, 10);
            try {
              await db.execute(sql`
                DELETE FROM matches
                WHERE id IN (
                  SELECT id FROM matches
                  WHERE completed_at IS NULL
                    AND all_prompts_answered = false
                    AND last_activity_at < ${cutoff}
                    AND NOT (
                      mode = 'daily'
                      AND player_id IS NOT NULL
                      AND daily_date_utc >= ${referenceDateUtc}
                    )
                    AND NOT (
                      mode = 'ranked'
                      AND ranked_week IS NOT NULL
                    )
                    AND id <> ${match.matchId}
                  FOR UPDATE SKIP LOCKED
                )
              `);
            } catch (error) {
              // The match exists already; the next one that is created cleans up again.
              logDbError("match cleanup", error);
            }
          }

          return result;
        } catch (error) {
          mapPgTriviaError(error);
        }
      },

      async withMatch<T>(
        matchId: string,
        fn: (tx: ServerTriviaStore) => Promise<T>
      ): Promise<T> {
        if (txContext && txContext.matchId === matchId) {
          return await fn(store);
        }
        try {
          const db = requireDb();
          return await db.transaction(async (tx) => {
            await tx.execute(
              sql`SELECT set_config('lock_timeout', ${`${lockTimeoutMs}ms`}, true)`
            );
            // Lock players before matches to match deleteAccount's lock order and avoid deadlocks.
            const accountGuard = getActiveAccountGuard();
            const guestGuardId = getActiveGuestGuardPlayerId();
            if (accountGuard) {
              await assertAccountOwnedInTx(
                tx,
                accountGuard.playerId,
                accountGuard.userId
              );
            } else if (guestGuardId) {
              await assertGuestUnclaimedInTx(tx, guestGuardId);
            } else {
              // Preserve canonical lock order (players before matches) for background jobs & direct calls.
              const [owner] = await tx
                .select({ playerId: matches.playerId })
                .from(matches)
                .where(eq(matches.id, matchId))
                .limit(1);
              if (owner?.playerId) {
                await tx
                  .select({ id: players.id })
                  .from(players)
                  .where(eq(players.id, owner.playerId))
                  .for("update");
              }
            }
            const [lockedRow] = await tx
              .select()
              .from(matches)
              .where(eq(matches.id, matchId))
              .for("update");
            const txStore = buildStoreOnExecutor(() => tx, {
              matchId,
              cachedMatch: lockedRow ? rowToStoredMatch(lockedRow) : null,
              hasCachedMatch: true,
            });
            return await fn(txStore);
          });
        } catch (error) {
          mapPgTriviaError(error);
        }
      },

      async getDailyAttempt(
        clientId: string,
        dailyDateUtc: string
      ): Promise<DailyStatus["attempt"]> {
        const playerId = clientId.toLowerCase();
        try {
          await assertGuestUnclaimedRead(getExecutor(), playerId);
          const [row] = await getExecutor()
            .select({ id: matches.id, state: matches.state })
            .from(matches)
            .where(
              and(
                eq(matches.mode, "daily"),
                eq(matches.playerId, playerId),
                eq(matches.dailyDateUtc, dailyDateUtc)
              )
            )
            .limit(1);
          return row ? { matchId: row.id, summary: row.state.summary } : null;
        } catch (error) {
          mapPgTriviaError(error);
        }
      },

      async listRecentPromptIds(
        clientId: string,
        mode: "casual",
        matchCount: number
      ): Promise<readonly string[]> {
        const safeCount = Math.max(0, Math.floor(matchCount));
        if (safeCount === 0) return [];
        const playerId = clientId.toLowerCase();
        try {
          await assertGuestUnclaimedRead(getExecutor(), playerId);
          const rows = await getExecutor()
            .select({ state: matches.state })
            .from(matches)
            .where(and(eq(matches.playerId, playerId), eq(matches.mode, mode)))
            .orderBy(desc(matches.startedAt), desc(matches.seq))
            .limit(safeCount);
          return rows.flatMap((row) => row.state.promptIds);
        } catch (error) {
          mapPgTriviaError(error);
        }
      },

      async listCompletedSummaries(
        clientId: string,
        limit = 5
      ): Promise<readonly MatchSummary[]> {
        const safeLimit = Math.max(
          0,
          Math.min(MAX_STORED_RECENT_MATCHES, Math.floor(limit))
        );
        if (safeLimit === 0) return [];
        const playerId = clientId.toLowerCase();
        try {
          await assertGuestUnclaimedRead(getExecutor(), playerId);
          const rows = await getExecutor()
            .select({ state: matches.state })
            .from(matches)
            .where(
              and(
                eq(matches.playerId, playerId),
                isNotNull(matches.completedAt),
                eq(matches.leftEarly, false)
              )
            )
            .orderBy(desc(matches.completedAt), desc(matches.seq))
            .limit(safeLimit);
          return rows
            .map((row) => row.state.summary)
            .filter((summary): summary is MatchSummary => summary !== null);
        } catch (error) {
          mapPgTriviaError(error);
        }
      },

      async getPickCount(
        promptId: string,
        normalizedCanonical: string,
        baseline: number
      ): Promise<number> {
        try {
          const [row] = await getExecutor()
            .select({ count: answerPickCounts.count })
            .from(answerPickCounts)
            .where(
              and(
                eq(answerPickCounts.promptId, promptId),
                eq(answerPickCounts.normalizedCanonical, normalizedCanonical)
              )
            )
            .limit(1);
          return row ? row.count : Math.max(0, baseline);
        } catch (error) {
          mapPgTriviaError(error);
        }
      },

      async getPickCountsByPromptIds(
        promptIds: readonly string[]
      ): Promise<ReadonlyMap<string, ReadonlyMap<string, number>>> {
        const uniqueIds = [...new Set(promptIds)];
        const result = new Map<string, Map<string, number>>();
        if (uniqueIds.length === 0) {
          return result;
        }
        try {
          const rows = await getExecutor()
            .select({
              promptId: answerPickCounts.promptId,
              normalizedCanonical: answerPickCounts.normalizedCanonical,
              count: answerPickCounts.count,
            })
            .from(answerPickCounts)
            .where(inArray(answerPickCounts.promptId, uniqueIds));
          for (const row of rows) {
            let byCanonical = result.get(row.promptId);
            if (!byCanonical) {
              byCanonical = new Map<string, number>();
              result.set(row.promptId, byCanonical);
            }
            byCanonical.set(row.normalizedCanonical, row.count);
          }
          return result;
        } catch (error) {
          mapPgTriviaError(error);
        }
      },

      async incrementPickCount(
        promptId: string,
        normalizedCanonical: string,
        baseline: number
      ): Promise<number> {
        const safeBaseline = Math.max(0, Math.floor(baseline));
        try {
          const [row] = await getExecutor()
            .insert(answerPickCounts)
            .values({
              promptId,
              normalizedCanonical,
              count: safeBaseline + 1,
              updatedAt: new Date(),
            })
            .onConflictDoUpdate({
              target: [
                answerPickCounts.promptId,
                answerPickCounts.normalizedCanonical,
              ],
              set: {
                count: sql`${answerPickCounts.count} + 1`,
                updatedAt: sql`now()`,
              },
            })
            .returning({ count: answerPickCounts.count });
          return row!.count;
        } catch (error) {
          mapPgTriviaError(error);
        }
      },

      async saveMissingAnswerReport(
        report: StoredServerMissingAnswerReport
      ): Promise<void> {
        const createdMs = Date.parse(report.createdAtIso);
        const guestGuardId = getActiveGuestGuardPlayerId();
        const accountGuard = getActiveAccountGuard();
        try {
          if (accountGuard) {
            const db = requireDb();
            await db.transaction(async (tx) => {
              await tx.execute(
                sql`SELECT set_config('lock_timeout', ${`${lockTimeoutMs}ms`}, true)`
              );
              await assertAccountOwnedInTx(
                tx,
                accountGuard.playerId,
                accountGuard.userId
              );
              const [ownedMatch] = await tx
                .select({ id: matches.id })
                .from(matches)
                .where(
                  and(
                    eq(matches.id, report.matchId),
                    eq(matches.playerId, accountGuard.playerId)
                  )
                )
                .limit(1);
              if (!ownedMatch) {
                throw accountGoneError();
              }
              await tx
                .insert(missingAnswerReports)
                .values({
                  id: report.id,
                  matchId: report.matchId,
                  promptId: report.promptId,
                  submittedAnswer: report.submittedAnswer,
                  note: report.note,
                  createdAt: new Date(
                    Number.isFinite(createdMs) ? createdMs : Date.now()
                  ),
                })
                .onConflictDoNothing({ target: missingAnswerReports.id });
            });
            return;
          }
          if (guestGuardId) {
            const db = requireDb();
            await db.transaction(async (tx) => {
              await assertGuestUnclaimedInTx(tx, guestGuardId);
              await tx
                .insert(missingAnswerReports)
                .values({
                  id: report.id,
                  matchId: report.matchId,
                  promptId: report.promptId,
                  submittedAnswer: report.submittedAnswer,
                  note: report.note,
                  createdAt: new Date(
                    Number.isFinite(createdMs) ? createdMs : Date.now()
                  ),
                })
                .onConflictDoNothing({ target: missingAnswerReports.id });
            });
            return;
          }
          await getExecutor()
            .insert(missingAnswerReports)
            .values({
              id: report.id,
              matchId: report.matchId,
              promptId: report.promptId,
              submittedAnswer: report.submittedAnswer,
              note: report.note,
              createdAt: new Date(
                Number.isFinite(createdMs) ? createdMs : Date.now()
              ),
            })
            .onConflictDoNothing({ target: missingAnswerReports.id });
        } catch (error) {
          mapPgTriviaError(error);
        }
      },

      async listMissingAnswerReports(): Promise<
        readonly StoredServerMissingAnswerReport[]
      > {
        try {
          const rows = await getExecutor()
            .select()
            .from(missingAnswerReports)
            .orderBy(asc(missingAnswerReports.createdAt));
          return rows.map((row) => ({
            id: row.id,
            matchId: row.matchId,
            promptId: row.promptId,
            submittedAnswer: row.submittedAnswer,
            note: row.note,
            createdAtIso: row.createdAt.toISOString(),
          }));
        } catch (error) {
          mapPgTriviaError(error);
        }
      },

      async listPendingCoinMatches(
        clientId: string
      ): Promise<readonly PendingCoinMatch[]> {
        const playerId = clientId.toLowerCase();
        try {
          const rows = await getExecutor()
            .select()
            .from(matches)
            .where(
              and(eq(matches.playerId, playerId), eq(matches.coinsPending, true))
            );
          const pending: PendingCoinMatch[] = [];
          for (const row of rows) {
            const match = rowToStoredMatch(row);
            if (match.summary && match.summary.shoozCoinsEarned > 0) {
              pending.push({
                matchId: match.matchId,
                coins: match.summary.shoozCoinsEarned,
                payKey: getMatchPayKey(match),
              });
            }
          }
          return pending;
        } catch (error) {
          mapPgTriviaError(error);
        }
      },

      async clearMatchCoinsPending(matchId: string): Promise<void> {
        await store.withMatch(matchId, async (tx) => {
          const match = await tx.getMatch(matchId);
          if (!match || !match.coinsPending) return;
          await tx.saveMatch({ ...match, coinsPending: false });
        });
      },

      async listPlayedUnfinishedMatchIds(
        clientId: string
      ): Promise<readonly string[]> {
        const playerId = clientId.toLowerCase();
        try {
          const rows = await getExecutor()
            .select({ id: matches.id, state: matches.state })
            .from(matches)
            .where(
              and(
                eq(matches.playerId, playerId),
                isNull(matches.completedAt),
                eq(matches.allPromptsAnswered, true)
              )
            );
          return rows
            .filter((row) => !row.state.summary)
            .map((row) => row.id);
        } catch (error) {
          mapPgTriviaError(error);
        }
      },

      ranked: buildRankedStore(getExecutor),
    };

    return store;
  }

  function buildRankedStore(getExecutor: () => PgExecutor): RankedStore {
    async function selectOpenRankedMatch(
      executor: PgExecutor,
      playerId: string
    ): Promise<OpenRankedMatchSnapshot | null> {
      const [row] = await executor
        .select({ id: matches.id, startedAt: matches.startedAt })
        .from(matches)
        .where(
          and(
            eq(matches.playerId, playerId),
            eq(matches.mode, "ranked"),
            isNull(matches.completedAt),
            isNotNull(matches.rankedWeek)
          )
        )
        .limit(1);
      return row ? { matchId: row.id, startedAtMs: row.startedAt.getTime() } : null;
    }

    return {
      async getOpenRankedMatch(
        rawPlayerId: string
      ): Promise<OpenRankedMatchSnapshot | null> {
        const playerId = rawPlayerId.toLowerCase();
        try {
          return await selectOpenRankedMatch(getExecutor(), playerId);
        } catch (error) {
          mapPgTriviaError(error);
        }
      },

      async getRankedStatusData(rawPlayerId: string, weekId: string) {
        const playerId = rawPlayerId.toLowerCase();
        try {
          const executor = getExecutor();
          const [[playerRow], weekRows, openMatch] = await Promise.all([
            executor
              .select({
                rating: rankedPlayers.rating,
                division: rankedPlayers.division,
                bestDivision: rankedPlayers.bestDivision,
              })
              .from(rankedPlayers)
              .where(eq(rankedPlayers.playerId, playerId))
              .limit(1),
            executor
              .select({
                id: matches.id,
                baseScore: matches.baseScore,
                completedAt: matches.completedAt,
                startedAt: matches.startedAt,
              })
              .from(matches)
              .where(
                and(
                  eq(matches.mode, "ranked"),
                  eq(matches.rankedWeek, weekId),
                  eq(matches.playerId, playerId)
                )
              ),
            selectOpenRankedMatch(executor, playerId),
          ]);

          return {
            player: playerRow ?? {
              rating: 0,
              division: "sunday_league",
              bestDivision: "sunday_league",
            },
            weekMatches: weekRows.map((row) => ({
              matchId: row.id,
              baseScore: row.baseScore,
              completedAtMs: row.completedAt ? row.completedAt.getTime() : null,
              startedAtMs: row.startedAt.getTime(),
            })),
            openMatch,
          };
        } catch (error) {
          mapPgTriviaError(error);
        }
      },

      async runCreateRankedMatchTx<T>(
        rawPlayerId: string,
        weekId: string,
        fn: (tx: CreateRankedMatchTxContext) => Promise<T>
      ): Promise<T> {
        const playerId = rawPlayerId.toLowerCase();
        try {
          const db = requireDb();
          return await db.transaction(async (tx) => {
            await tx.execute(
              sql`SELECT set_config('lock_timeout', ${`${lockTimeoutMs}ms`}, true)`
            );
            // Lock players row FOR UPDATE so concurrent starts serialize strictly.
            await upsertPlayer(tx, playerId);
            await tx
              .select({ id: players.id })
              .from(players)
              .where(eq(players.id, playerId))
              .for("update");

            const txCtx: CreateRankedMatchTxContext = {
              async countWeekMatches(): Promise<number> {
                const [row] = await tx
                  .select({ count: sql<number>`count(*)::int` })
                  .from(matches)
                  .where(
                    and(
                      eq(matches.mode, "ranked"),
                      eq(matches.rankedWeek, weekId),
                      eq(matches.playerId, playerId)
                    )
                  );
                return row?.count ?? 0;
              },

              async getOpenRankedMatch(): Promise<OpenRankedMatchSnapshot | null> {
                return await selectOpenRankedMatch(tx, playerId);
              },

              async getPromptHistory(): Promise<readonly RankedPromptHistoryEntry[]> {
                // Single bounded, indexed query extracting prompt IDs in SQL (never loads whole match states).
                const res = await tx.execute<{
                  prompt_id: string;
                  last_seen_ms: number;
                  last_seen_seq: string;
                  week_ranked_ms: number | null;
                  week_ranked_seq: string | null;
                }>(sql`
                  WITH player_matches AS (
                    (
                      SELECT
                        mode,
                        ranked_week,
                        started_at,
                        seq,
                        state -> 'promptIds' AS prompt_ids
                      FROM matches
                      WHERE player_id = ${playerId}
                        AND mode = 'ranked'
                        AND ranked_week = ${weekId}
                      ORDER BY started_at DESC, seq DESC
                      LIMIT 30
                    )
                    UNION ALL
                    (
                      SELECT
                        mode,
                        ranked_week,
                        started_at,
                        seq,
                        state -> 'promptIds' AS prompt_ids
                      FROM matches
                      WHERE player_id = ${playerId}
                      ORDER BY started_at DESC, seq DESC
                      LIMIT 200
                    )
                  )
                  SELECT
                    p.prompt_id,
                    MAX(EXTRACT(EPOCH FROM pm.started_at) * 1000)::double precision AS last_seen_ms,
                    MAX(pm.seq)::bigint AS last_seen_seq,
                    MAX(
                      CASE
                        WHEN pm.mode = 'ranked' AND pm.ranked_week = ${weekId}
                        THEN EXTRACT(EPOCH FROM pm.started_at) * 1000
                      END
                    )::double precision AS week_ranked_ms,
                    MAX(
                      CASE
                        WHEN pm.mode = 'ranked' AND pm.ranked_week = ${weekId}
                        THEN pm.seq
                      END
                    )::bigint AS week_ranked_seq
                  FROM player_matches pm
                  CROSS JOIN LATERAL jsonb_array_elements_text(pm.prompt_ids) AS p(prompt_id)
                  WHERE jsonb_typeof(pm.prompt_ids) = 'array'
                  GROUP BY p.prompt_id
                `);

                return res.rows.map((row) => ({
                  promptId: row.prompt_id,
                  lastSeenMs: Number(row.last_seen_ms),
                  lastSeenSeq: Number(row.last_seen_seq),
                  weekRankedMs:
                    row.week_ranked_ms === null ? null : Number(row.week_ranked_ms),
                  weekRankedSeq:
                    row.week_ranked_seq === null ? null : Number(row.week_ranked_seq),
                }));
              },

              async insertMatch(match: StoredServerMatch): Promise<void> {
                const row = storedMatchToRow(match);
                await tx.insert(matches).values(row);
              },
            };

            return await fn(txCtx);
          });
        } catch (error) {
          mapPgTriviaError(error);
        }
      },

      async applyRankedFinish(
        params: RankedFinishTxParams
      ): Promise<RankedFinishTxResult> {
        const playerId = params.playerId.toLowerCase();
        try {
          const executor = getExecutor();
          const [currentRow] = await executor
            .select({
              rating: rankedPlayers.rating,
              division: rankedPlayers.division,
              bestDivision: rankedPlayers.bestDivision,
            })
            .from(rankedPlayers)
            .where(eq(rankedPlayers.playerId, playerId))
            .for("update");

          const ratingBefore = currentRow?.rating ?? 0;
          const divisionBefore = currentRow?.division ?? "sunday_league";
          const bestBefore = currentRow?.bestDivision ?? "sunday_league";

          const ratingAfter = Math.max(
            0,
            getNextRating(ratingBefore, params.baseScore)
          );
          const divisionAfter = getNextDivision(divisionBefore, ratingAfter);
          const bestDivision = isHigherDivision(divisionAfter, bestBefore)
            ? divisionAfter
            : bestBefore;

          const weekRows = await executor
            .select({
              id: matches.id,
              baseScore: matches.baseScore,
              completedAt: matches.completedAt,
            })
            .from(matches)
            .where(
              and(
                eq(matches.mode, "ranked"),
                eq(matches.rankedWeek, params.weekId),
                eq(matches.playerId, playerId)
              )
            );

          const otherCompletedScores = weekRows
            .filter((row) => row.id !== params.matchId && row.completedAt !== null)
            .map((row) => row.baseScore);
          const { weeklyScore: weeklyScoreBefore } =
            computeWeeklyScore(otherCompletedScores);
          const { weeklyScore: weeklyScoreAfter } = computeWeeklyScore([
            ...otherCompletedScores,
            params.baseScore,
          ]);
          const totalStartedInWeek = weekRows.some((row) => row.id === params.matchId)
            ? weekRows.length
            : weekRows.length + 1;
          const matchesLeft = Math.max(
            0,
            RANKED_RULES.matchesPerWeek - totalStartedInWeek
          );

          await executor
            .insert(rankedPlayers)
            .values({
              playerId,
              rating: ratingAfter,
              division: divisionAfter,
              bestDivision,
              updatedAt: new Date(params.completedAtMs),
            })
            .onConflictDoUpdate({
              target: rankedPlayers.playerId,
              set: {
                rating: ratingAfter,
                division: divisionAfter,
                bestDivision,
                updatedAt: new Date(params.completedAtMs),
              },
            });

          return {
            ratingBefore,
            ratingAfter,
            rankedResult: {
              weekId: params.weekId,
              ratingBefore,
              ratingAfter,
              divisionBefore,
              divisionAfter,
              weeklyScoreBefore,
              weeklyScoreAfter,
              matchesLeft,
            },
          };
        } catch (error) {
          mapPgTriviaError(error);
        }
      },

      async closeOverdueRankedBatch(
        params: CloseOverdueRankedBatchParams
      ): Promise<CloseOverdueRankedBatchResult> {
        const safeBatchSize = Math.max(
          1,
          Math.min(500, Math.floor(params.batchSize))
        );
        const cutoff = new Date(params.cutoffMs);
        try {
          const db = requireDb();
          return await db.transaction(async (tx) => {
            await tx.execute(
              sql`SELECT set_config('lock_timeout', ${`${lockTimeoutMs}ms`}, true)`
            );

            // Lock order: players (sorted by id ASC, SKIP LOCKED) BEFORE matches (SKIP LOCKED).
            const lockedPlayersRes = await tx.execute<{ id: string }>(sql`
              SELECT p.id
              FROM players p
              WHERE p.id IN (
                SELECT DISTINCT m.player_id
                FROM matches m
                WHERE m.mode = 'ranked'
                  AND m.completed_at IS NULL
                  AND m.ranked_week IS NOT NULL
                  AND m.started_at <= ${cutoff}
                  AND m.player_id IS NOT NULL
                LIMIT ${safeBatchSize}
              )
              ORDER BY p.id ASC
              FOR UPDATE OF p SKIP LOCKED
            `);
            const lockedPlayerIds = lockedPlayersRes.rows
              .map((r) => r.id)
              .filter((id): id is string => typeof id === "string" && id.length > 0);
            if (lockedPlayerIds.length === 0) {
              return { closedCount: 0, pendingCoins: [] };
            }

            const overdueRows = await tx
              .select()
              .from(matches)
              .where(
                and(
                  inArray(matches.playerId, lockedPlayerIds),
                  eq(matches.mode, "ranked"),
                  isNull(matches.completedAt),
                  isNotNull(matches.rankedWeek),
                  lte(matches.startedAt, cutoff)
                )
              )
              .orderBy(asc(matches.id))
              .for("update", { skipLocked: true });

            let closedCount = 0;
            const pendingCoins: ClosedRankedCoinItem[] = [];

            for (const row of overdueRows) {
              const stored = rowToStoredMatch(row);
              const txStore = buildStoreOnExecutor(() => tx, {
                matchId: stored.matchId,
                cachedMatch: stored,
                hasCachedMatch: true,
              });
              const coinItem = await params.closeMatch(txStore, stored);
              closedCount += 1;
              if (coinItem) {
                pendingCoins.push(coinItem);
              }
            }

            return { closedCount, pendingCoins };
          });
        } catch (error) {
          mapPgTriviaError(error);
        }
      },
    };
  }

  return buildStoreOnExecutor(requireDb);
}
