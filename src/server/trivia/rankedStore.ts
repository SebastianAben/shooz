import type { RankedDivision } from "@/contracts/leaderboard";
import type { RankedMatchResult } from "@/contracts/ranked";
import type { PendingCoinMatch } from "../wallet/walletService";
import type { StoredServerMatch } from "./serverTriviaService";

export interface RankedPromptHistoryEntry {
  readonly promptId: string;
  readonly lastSeenMs: number;
  readonly lastSeenSeq: number;
  readonly weekRankedMs: number | null;
  readonly weekRankedSeq: number | null;
}

export interface RankedPlayerSnapshot {
  readonly rating: number;
  readonly division: RankedDivision;
  readonly bestDivision: RankedDivision;
}

export interface RankedWeekMatchSnapshot {
  readonly matchId: string;
  readonly baseScore: number;
  readonly completedAtMs: number | null;
  readonly startedAtMs: number;
}

export interface OpenRankedMatchSnapshot {
  readonly matchId: string;
  readonly startedAtMs: number;
}

export interface CreateRankedMatchTxContext {
  readonly countWeekMatches: () => Promise<number>;
  readonly getOpenRankedMatch: () => Promise<OpenRankedMatchSnapshot | null>;
  readonly getPromptHistory: () => Promise<readonly RankedPromptHistoryEntry[]>;
  readonly insertMatch: (match: StoredServerMatch) => Promise<void>;
}

export interface RankedFinishTxParams {
  readonly playerId: string;
  readonly matchId: string;
  readonly weekId: string;
  readonly baseScore: number;
  /** The player gave at least one answer. Only such a match counts for the weekly reward. */
  readonly answered: boolean;
  readonly completedAtMs: number;
}

export interface RankedFinishTxResult {
  readonly rankedResult: RankedMatchResult;
  readonly ratingBefore: number;
  readonly ratingAfter: number;
}

export interface ClosedRankedCoinItem extends PendingCoinMatch {
  readonly clientId: string;
}

/**
 * Small Ranked persistence interface implemented by the PostgreSQL store.
 * File/memory stores omit `ranked` on `ServerTriviaStore` and report Ranked unavailable.
 */
export interface RankedStore {
  getOpenRankedMatch(playerId: string): Promise<OpenRankedMatchSnapshot | null>;
  getRankedStatusData(
    playerId: string,
    weekId: string
  ): Promise<{
    readonly player: RankedPlayerSnapshot;
    readonly weekMatches: readonly RankedWeekMatchSnapshot[];
    readonly openMatch: OpenRankedMatchSnapshot | null;
  }>;
  runCreateRankedMatchTx<T>(
    playerId: string,
    weekId: string,
    fn: (tx: CreateRankedMatchTxContext) => Promise<T>
  ): Promise<T>;
  /** Must run on a transactional store (inside `withMatch`). */
  applyRankedFinish(params: RankedFinishTxParams): Promise<RankedFinishTxResult>;
  /** Ids of open matches started at or before `cutoffMs`, in the order of their ids, after `afterId`. */
  listOverdueRankedMatchIds(
    cutoffMs: number,
    afterId: string | null,
    limit: number
  ): Promise<readonly string[]>;
}
