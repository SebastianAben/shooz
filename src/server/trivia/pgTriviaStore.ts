import { and, asc, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { DailyStatus } from "@/contracts/repositories";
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
  type FootballKrillionDb,
  type MatchRow,
  type NewMatchRow,
} from "@/db";
import {
  getActiveAccountGuard,
  getActiveGuestGuardPlayerId,
} from "@/server/identity";
import { TriviaServiceError, isTriviaServiceError } from "../wallet/serviceError";
import type { PendingCoinMatch } from "../wallet/walletService";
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
  readonly db?: FootballKrillionDb;
  readonly lockTimeoutMs?: number;
  readonly abandonedMatchInactivityMs?: number;
}

type PgExecutor = Pick<
  FootballKrillionDb,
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

  function requireDb(): FootballKrillionDb {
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
            }
            const [lockedRow] = await tx
              .select()
              .from(matches)
              .where(eq(matches.id, matchId))
              .for("update");
            if (lockedRow?.playerId && !accountGuard && !guestGuardId) {
              await assertGuestUnclaimedInTx(tx, lockedRow.playerId);
            }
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
            if (match.summary && match.summary.krillCoinsEarned > 0) {
              pending.push({
                matchId: match.matchId,
                coins: match.summary.krillCoinsEarned,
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
    };

    return store;
  }

  return buildStoreOnExecutor(requireDb);
}
