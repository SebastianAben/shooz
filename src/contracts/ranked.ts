import type { RankedDivision } from "./leaderboard";

/** Every number of the Ranked rules (docs/pb11-ranked-spec.md §2 and §3). Division limits: `RANKED_DIVISIONS`. */
export const RANKED_RULES = {
  matchesPerWeek: 15,
  /** The best matches of the week that make the weekly score. */
  countedMatches: 5,
  /** A match of 300 points plays at rating 1,500. */
  ratingPerPoint: 5,
  /** The rating moves this part of the way towards that. */
  ratingDivisor: 8,
  /** A player goes down only when the rating is more than this below the division's limit. */
  demotionBuffer: 100,
  /** An unfinished match is closed with the points so far. */
  matchLifetimeMs: 2 * 60 * 60 * 1000,
} as const;

/** What one Ranked match changed. Part of the match summary, for the player only. */
export interface RankedMatchResult {
  /** ISO week in which the match started, for example "2026-W53". */
  readonly weekId: string;
  readonly ratingBefore: number;
  readonly ratingAfter: number;
  readonly divisionBefore: RankedDivision;
  readonly divisionAfter: RankedDivision;
  readonly weeklyScoreBefore: number;
  readonly weeklyScoreAfter: number;
  readonly matchesLeft: number;
}

/** Why Ranked cannot be played: no accounts on this server, a guest, or an account that has not chosen a name yet. */
export type RankedClosedReason = "accounts_off" | "sign_in" | "account_setup";

export type RankedStatus =
  | { readonly open: false; readonly reason: RankedClosedReason }
  | {
      readonly open: true;
      readonly weekId: string;
      readonly weekEndsAtIso: string;
      readonly rating: number;
      readonly division: RankedDivision;
      readonly bestDivision: RankedDivision;
      /** Started matches of this week, the open one included. */
      readonly matchesUsed: number;
      readonly matchesLeft: number;
      readonly weeklyScore: number;
      /** The scores that count, highest first, at most five. */
      readonly countedScores: readonly number[];
      /** An unfinished match that can be resumed. */
      readonly openMatchId: string | null;
      /** Closed weeks the player has not been told about. */
      readonly news: RankedRewardNews | null;
    };

/** Error codes of `POST /api/matches` for Ranked. `RANKED_IN_PROGRESS` carries `matchId` in its details. */
export type RankedErrorCode =
  | "RANKED_ACCOUNT_NEEDED"
  | "RANKED_LIMIT_REACHED"
  | "RANKED_IN_PROGRESS";

export interface RankedRepository {
  getStatus(): Promise<RankedStatus>;
  /** The player has read the news up to and including this week. */
  markNewsSeen(weekId: string): Promise<void>;
}

export const RANKED_REWARD_RULES = {
  /** Finished matches in the week that are needed for the reward. */
  minMatches: 5,
} as const;

/** A closed week as its player sees it. The tickets are already in the wallet. */
export interface RankedWeekReward {
  readonly weekId: string;
  readonly place: number;
  readonly players: number;
  readonly weeklyScore: number;
  readonly division: RankedDivision;
  /** 0 when fewer than five matches were finished. */
  readonly tickets: number;
}

/** What the player has not seen yet. */
export interface RankedRewardNews {
  readonly latest: RankedWeekReward;
  /** Weeks since the last visit that gave tickets. The latest one need not be among them. */
  readonly rewardedWeeks: number;
  readonly totalTickets: number;
}
