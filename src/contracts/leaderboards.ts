import type { RankedDivision } from "./leaderboard";

export const LEADERBOARD_IDS = ["daily", "weekly", "global"] as const;
export type LeaderboardId = (typeof LEADERBOARD_IDS)[number];

export const LEADERBOARD_RULES = {
  pageSize: 25,
  /** Places after this are only shown to the player himself. */
  maxPlaces: 500,
  globalMinMatches: 10,
} as const;

/** One place. It never carries an id: for a moved guest that is still the id of his device. */
export interface LeaderboardRow {
  readonly rank: number;
  readonly displayName: string;
  readonly equippedSkinId: string;
  /** Null on the Daily board, which has nothing to do with Ranked. */
  readonly division: RankedDivision | null;
  /** Daily: points. Weekly: best five together. Global: rating. */
  readonly score: number;
  /** Daily: correct answers. Weekly: best match. Global: finished Ranked matches. */
  readonly detail: number;
  readonly isMe: boolean;
}

export interface LeaderboardPage {
  readonly board: LeaderboardId;
  /** The UTC day, the ISO week, or "all". Always chosen by the server. */
  readonly period: string;
  readonly resetsAtIso: string | null;
  readonly rows: readonly LeaderboardRow[];
  /** The asking player's place, also when it is on another page. */
  readonly me: LeaderboardRow | null;
  readonly totalPlayers: number;
  readonly nextOffset: number | null;
  readonly viewer: {
    readonly signedIn: boolean;
    /** Finished Ranked matches, for "7 of 10" on the Global board. */
    readonly rankedMatches: number;
  };
}

/** The own place after a match, for Full Time. */
export interface MatchPlace {
  readonly board: "daily" | "weekly";
  readonly rank: number;
  readonly totalPlayers: number;
}

/** Error code of the rankings on a server without a database. */
export const RANKINGS_OFF = "RANKINGS_OFF";

export interface LeaderboardsRepository {
  getPage(board: LeaderboardId, offset?: number): Promise<LeaderboardPage>;
}
