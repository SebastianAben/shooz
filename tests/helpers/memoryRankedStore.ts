import type { RankedDivision } from "@/contracts/leaderboard";
import { RANKED_RULES } from "@/contracts/ranked";
import {
  computeWeeklyScore,
  getNextDivision,
  getNextRating,
  isHigherDivision,
} from "@/engine/ranked/ladder";
import {
  createLocalServerStore,
  type CreateLocalServerStoreOptions,
  type RankedPromptHistoryEntry,
  type RankedStore,
  type ServerTriviaStore,
  type StoredServerMatch,
} from "@/server/trivia";

/**
 * Test-only in-memory RankedStore layered on top of `createLocalServerStore`
 * for unit tests that exercise Ranked gameplay rules without PostgreSQL.
 */
export function createMemoryRankedTriviaStore(
  options: CreateLocalServerStoreOptions = { persistFilePath: null }
): ServerTriviaStore {
  const base = createLocalServerStore(options);
  const allMatches = new Map<string, { seq: number; match: StoredServerMatch }>();
  const playersMap = new Map<
    string,
    { rating: number; division: RankedDivision; bestDivision: RankedDivision }
  >();
  let nextSeq = 1;

  const ranked: RankedStore = {
    async getOpenRankedMatch(rawPlayerId) {
      const playerId = rawPlayerId.toLowerCase();
      for (const { match } of allMatches.values()) {
        if (
          match.clientId === playerId &&
          match.mode === "ranked" &&
          match.rankedWeek &&
          match.completedAtIso === null
        ) {
          return {
            matchId: match.matchId,
            startedAtMs: Date.parse(match.startedAtIso),
          };
        }
      }
      return null;
    },

    async getRankedStatusData(rawPlayerId, weekId) {
      const playerId = rawPlayerId.toLowerCase();
      const player = playersMap.get(playerId) ?? {
        rating: 0,
        division: "sunday_league" as RankedDivision,
        bestDivision: "sunday_league" as RankedDivision,
      };
      const weekMatches = [];
      for (const { match } of allMatches.values()) {
        if (
          match.clientId === playerId &&
          match.mode === "ranked" &&
          match.rankedWeek === weekId
        ) {
          weekMatches.push({
            matchId: match.matchId,
            baseScore: match.baseScore,
            completedAtMs: match.completedAtIso
              ? Date.parse(match.completedAtIso)
              : null,
            startedAtMs: Date.parse(match.startedAtIso),
          });
        }
      }
      return {
        player,
        weekMatches,
        openMatch: await ranked.getOpenRankedMatch(playerId),
      };
    },

    async runCreateRankedMatchTx(rawPlayerId, weekId, fn) {
      const playerId = rawPlayerId.toLowerCase();
      return await fn({
        async countWeekMatches() {
          let count = 0;
          for (const { match } of allMatches.values()) {
            if (
              match.clientId === playerId &&
              match.mode === "ranked" &&
              match.rankedWeek === weekId
            ) {
              count += 1;
            }
          }
          return count;
        },
        async getOpenRankedMatch() {
          return await ranked.getOpenRankedMatch(playerId);
        },
        async getPromptHistory() {
          const byPrompt = new Map<
            string,
            {
              lastSeenMs: number;
              lastSeenSeq: number;
              weekRankedMs: number | null;
              weekRankedSeq: number | null;
            }
          >();
          for (const { seq, match } of allMatches.values()) {
            if (match.clientId !== playerId) continue;
            const startedMs = Date.parse(match.startedAtIso);
            const isThisWeek =
              match.mode === "ranked" && match.rankedWeek === weekId;
            for (const promptId of match.promptIds) {
              const cur = byPrompt.get(promptId);
              if (!cur) {
                byPrompt.set(promptId, {
                  lastSeenMs: startedMs,
                  lastSeenSeq: seq,
                  weekRankedMs: isThisWeek ? startedMs : null,
                  weekRankedSeq: isThisWeek ? seq : null,
                });
              } else {
                cur.lastSeenMs = Math.max(cur.lastSeenMs, startedMs);
                cur.lastSeenSeq = Math.max(cur.lastSeenSeq, seq);
                if (isThisWeek) {
                  cur.weekRankedMs =
                    cur.weekRankedMs === null
                      ? startedMs
                      : Math.max(cur.weekRankedMs, startedMs);
                  cur.weekRankedSeq =
                    cur.weekRankedSeq === null
                      ? seq
                      : Math.max(cur.weekRankedSeq, seq);
                }
              }
            }
          }
          const result: RankedPromptHistoryEntry[] = [];
          for (const [promptId, stats] of byPrompt.entries()) {
            result.push({ promptId, ...stats });
          }
          return result;
        },
        async insertMatch(match) {
          allMatches.set(match.matchId, { seq: nextSeq++, match });
          await base.saveMatch(match);
        },
      });
    },

    async applyRankedFinish({ playerId: rawPlayerId, matchId, weekId, baseScore }) {
      const playerId = rawPlayerId.toLowerCase();
      const current = playersMap.get(playerId) ?? {
        rating: 0,
        division: "sunday_league" as RankedDivision,
        bestDivision: "sunday_league" as RankedDivision,
      };
      const ratingBefore = current.rating;
      const divisionBefore = current.division;
      const ratingAfter = Math.max(0, getNextRating(ratingBefore, baseScore));
      const divisionAfter = getNextDivision(divisionBefore, ratingAfter);
      const bestDivision = isHigherDivision(divisionAfter, current.bestDivision)
        ? divisionAfter
        : current.bestDivision;
      playersMap.set(playerId, {
        rating: ratingAfter,
        division: divisionAfter,
        bestDivision,
      });

      const weekRows = [...allMatches.values()]
        .map((x) => x.match)
        .filter(
          (m) =>
            m.clientId === playerId &&
            m.mode === "ranked" &&
            m.rankedWeek === weekId
        );
      const otherCompletedScores = weekRows
        .filter((m) => m.matchId !== matchId && m.completedAtIso !== null)
        .map((m) => m.baseScore);
      const { weeklyScore: weeklyScoreBefore } =
        computeWeeklyScore(otherCompletedScores);
      const { weeklyScore: weeklyScoreAfter } = computeWeeklyScore([
        ...otherCompletedScores,
        baseScore,
      ]);
      const totalStarted = weekRows.some((m) => m.matchId === matchId)
        ? weekRows.length
        : weekRows.length + 1;

      return {
        ratingBefore,
        ratingAfter,
        rankedResult: {
          weekId,
          ratingBefore,
          ratingAfter,
          divisionBefore,
          divisionAfter,
          weeklyScoreBefore,
          weeklyScoreAfter,
          matchesLeft: Math.max(0, RANKED_RULES.matchesPerWeek - totalStarted),
        },
      };
    },

    async closeOverdueRankedBatch({ cutoffMs, batchSize, closeMatch }) {
      const overdue = [...allMatches.values()]
        .map((x) => x.match)
        .filter(
          (m) =>
            m.mode === "ranked" &&
            m.rankedWeek &&
            m.completedAtIso === null &&
            Date.parse(m.startedAtIso) <= cutoffMs
        )
        .slice(0, batchSize);
      let closedCount = 0;
      const pendingCoins = [];
      for (const match of overdue) {
        const coin = await closeMatch(wrapped, match);
        closedCount += 1;
        if (coin) pendingCoins.push(coin);
      }
      return { closedCount, pendingCoins };
    },
  };

  const wrapped: ServerTriviaStore = {
    ...base,
    ranked,
    async saveMatch(match) {
      const existing = allMatches.get(match.matchId);
      allMatches.set(match.matchId, {
        seq: existing?.seq ?? nextSeq++,
        match,
      });
      await base.saveMatch(match);
    },
    async createMatch(match) {
      const res = await base.createMatch(match);
      if (res.created) {
        allMatches.set(match.matchId, { seq: nextSeq++, match });
      }
      return res;
    },
    async withMatch(matchId, fn) {
      return await base.withMatch(matchId, async (tx) => {
        const wrappedTx: ServerTriviaStore = {
          ...tx,
          ranked,
          async saveMatch(match) {
            const existing = allMatches.get(match.matchId);
            allMatches.set(match.matchId, {
              seq: existing?.seq ?? nextSeq++,
              match,
            });
            await tx.saveMatch(match);
          },
        };
        return await fn(wrappedTx);
      });
    },
  };

  return wrapped;
}
