import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  getDailyNumber,
  getNextUtcMidnightMs,
  getUtcDateKey,
  isUtcDateKey,
} from "@/contracts/daily";
import { GACHA_ECONOMY } from "@/contracts/gacha";
import {
  DEFAULT_QUESTION_TOPIC,
  GOAL_ANIMATIONS,
  GOAL_OUTCOME_BASE_POINTS,
  GOAL_TIER_BASE_POINTS,
  MATCH_CONFIG,
  QUESTION_TOPIC_METADATA,
  THEME_IDS,
  isQuestionTopic,
  type GameMode,
  type GoalAnimationId,
  type QuestionTopic,
  type ThemeId,
} from "@/contracts/game";
import {
  DEVICE_ID_PATTERN,
  type CompleteMatchOptions,
  type DailyStatus,
  type MatchHintPayload,
  type MissingAnswerReportInput,
  type PostMatchRareExample,
} from "@/contracts/repositories";
import {
  RANKED_RULES,
  type RankedMatchResult,
  type RankedStatus,
} from "@/contracts/ranked";
import { isSkinBonusActive, type SkinDefinition } from "@/contracts/skins";
import type {
  AnswerEvaluationResult,
  MatchPhase,
  MatchState,
  MatchSummary,
  PromptCategory,
  TriviaPromptPublic,
} from "@/contracts/trivia";
import {
  createAnimationSelectorState,
  selectNextGoalAnimation,
  type AnimationSelectorState,
} from "@/engine/match/animationSelector";
import {
  applyRarityUpgradeIfAvailable,
  calculateShoozCoinsReward,
  calculateScoreBreakdown,
  getEffectiveAnswerDurationMs,
  hasAvailableMatchHint,
} from "@/engine/match/casualBonus";
import { findAnswer } from "@/engine/match/findAnswer";
import { createShortNameIndex } from "@/engine/match/shortNames";
import { buildMatchHint } from "@/engine/match/matchHint";
import {
  normalizeFootballText,
  type AutocompleteEntity,
} from "@/engine/match/normalize";
import {
  computeWeeklyScore,
  getRankedWeek,
} from "@/engine/ranked/ladder";
import { getDb } from "@/db";
import { SKIN_ROSTER } from "@/repositories/local/skinRoster";
import {
  getActivePlayerContext,
  type ResolvedPlayer,
} from "@/server/identity";
import { enqueueByKey } from "../wallet/asyncQueue";
import { acquireFileLock, releaseFileLock } from "../wallet/fileLock";
import {
  TRIVIA_SERVICE_ERROR_BRAND,
  TriviaServiceError,
  isTriviaServiceError,
  type TriviaServiceStatusCode,
} from "../wallet/serviceError";
import {
  getServerWalletService,
  type PendingCoinMatch,
  type WalletService,
} from "../wallet/walletService";
import {
  isGameMode,
  loadCuratedDataset,
  toClientAutocompleteEntity,
  toPublicTriviaPrompt,
  type CuratedPromptRecord,
  type LoadedTriviaDataset,
} from "./datasetLoader";
import { createPgTriviaStore } from "./pgTriviaStore";
import type {
  ClosedRankedCoinItem,
  RankedPromptHistoryEntry,
  RankedStore,
} from "./rankedStore";

export {
  TRIVIA_SERVICE_ERROR_BRAND,
  TriviaServiceError,
  isTriviaServiceError,
  type TriviaServiceStatusCode,
};

const THEME_SET = new Set<string>(THEME_IDS);
export const MAX_STORED_RECENT_MATCHES = 50;
const MAX_STORED_ACTIVE_MATCHES = 500;
export const ABANDONED_MATCH_INACTIVITY_MS = 2 * 60 * 60 * 1000;
const MAX_PRUNED_MATCH_IDS = 1_000;
const PREVIEW_CLOCK_TOLERANCE_MS = 500;
// Bump when the public shape or on-disk data changes across dev hot reloads.
const SERVICE_VERSION = 19;
const TRIVIA_STORE_VERSION = 4;

export interface StoredServerMatch {
  readonly matchId: string;
  readonly clientId: string | null;
  readonly mode: GameMode;
  readonly theme: ThemeId;
  /** Active Casual question topic; undefined for Daily/Ranked and legacy matches. */
  readonly topic?: QuestionTopic;
  readonly equippedSkinId: string | null;
  readonly skinBonusActive: boolean;
  readonly promptIds: readonly string[];
  readonly currentPromptIndex: number;
  readonly promptStartedAtMs: number;
  readonly previewEndsAtMs: number;
  readonly answerDeadlineMs: number;
  readonly answerDurationMs: number;
  readonly hintUsed: boolean;
  readonly rarityUpgradeUsed: boolean;
  readonly playerSubmittedAnswer?: boolean;
  readonly animationSelector: AnimationSelectorState;
  readonly results: readonly AnswerEvaluationResult[];
  readonly baseScore: number;
  readonly skinBonusScore: number;
  readonly totalScore: number;
  readonly dailyDateUtc: string | null;
  readonly startedAtIso: string;
  readonly completedAtIso: string | null;
  readonly summary: MatchSummary | null;
  readonly coinsPending?: boolean;
  readonly spentHint?: { readonly promptId: string; readonly text: string };
  /** Quit before the last prompt: paid for its points, but not shown among the played matches. */
  readonly leftEarly?: boolean;
  /** ISO week in which a Ranked match started (null for non-Ranked and legacy pre-PB11 rows). */
  readonly rankedWeek?: string | null;
  readonly rankedRatingBefore?: number | null;
  readonly rankedRatingAfter?: number | null;
  /** How many prompts were actually shown to the player (Daily/Ranked one-at-a-time). */
  readonly shownPromptCount?: number;
  readonly resumes?: number;
}

export interface StoredServerMissingAnswerReport {
  readonly id: string;
  readonly matchId: string;
  readonly promptId: string;
  readonly submittedAnswer: string;
  readonly note: string;
  readonly createdAtIso: string;
}

export type CreateMatchStoreResult =
  | { readonly created: true }
  | {
      readonly created: false;
      readonly existingDaily: NonNullable<DailyStatus["attempt"]>;
    };

export interface ServerTriviaStore {
  getMatch(matchId: string): Promise<StoredServerMatch | null>;
  saveMatch(match: StoredServerMatch): Promise<void>;
  createMatch(match: StoredServerMatch): Promise<CreateMatchStoreResult>;
  withMatch<T>(
    matchId: string,
    fn: (tx: ServerTriviaStore) => Promise<T>
  ): Promise<T>;
  getDailyAttempt(
    clientId: string,
    dailyDateUtc: string
  ): Promise<DailyStatus["attempt"]>;
  listRecentPromptIds(
    clientId: string,
    mode: "casual",
    matchCount: number
  ): Promise<readonly string[]>;
  listCompletedSummaries(
    clientId: string,
    limit?: number
  ): Promise<readonly MatchSummary[]>;
  getPickCount(
    promptId: string,
    normalizedCanonical: string,
    baseline: number
  ): Promise<number>;
  getPickCountsByPromptIds(
    promptIds: readonly string[]
  ): Promise<ReadonlyMap<string, ReadonlyMap<string, number>>>;
  incrementPickCount(
    promptId: string,
    normalizedCanonical: string,
    baseline: number
  ): Promise<number>;
  saveMissingAnswerReport(
    report: StoredServerMissingAnswerReport
  ): Promise<void>;
  listMissingAnswerReports(): Promise<
    readonly StoredServerMissingAnswerReport[]
  >;
  listPendingCoinMatches(clientId: string): Promise<readonly PendingCoinMatch[]>;
  clearMatchCoinsPending(matchId: string): Promise<void>;
  /** Matches with every prompt answered whose completion request never arrived. */
  listPlayedUnfinishedMatchIds(clientId: string): Promise<readonly string[]>;
  /** Present on PostgreSQL stores; absent on local/memory stores where Ranked is unavailable. */
  readonly ranked?: RankedStore;
}

export interface LocalPersistedState {
  readonly matches: Record<string, StoredServerMatch>;
  readonly pickCounts: Record<string, number>;
  readonly reports: StoredServerMissingAnswerReport[];
}

export interface CreateLocalServerStoreOptions {
  /**
   * Path to local JSON persistence file (defaults to `.data/local-state.json`
   * outside test runs; set `null` for pure in-memory store).
   */
  readonly persistFilePath?: string | null;
  /** Maximum matches retained before completed history is pruned (default 500). */
  readonly maxStoredMatches?: number;
  /** Inactivity window (ms) after which abandoned in-progress matches expire (default 2h). */
  readonly abandonedMatchInactivityMs?: number;
}

function makePickKey(promptId: string, normalizedCanonical: string): string {
  return `${promptId}::${normalizedCanonical}`;
}

function resolveDefaultPersistPath(): string | null {
  if (process.env.NODE_ENV === "test" || process.env.VITEST) {
    return null;
  }
  // Not packed into the build: it is the data of whoever builds.
  return join(/* turbopackIgnore: true */ process.cwd(), ".data", "local-state.json");
}

export function getMatchLastActivityMs(match: StoredServerMatch): number {
  let latest = Number.isFinite(match.promptStartedAtMs) ? match.promptStartedAtMs : 0;
  const startedMs = Date.parse(match.startedAtIso);
  if (Number.isFinite(startedMs)) latest = Math.max(latest, startedMs);
  if (Number.isFinite(match.answerDeadlineMs)) {
    latest = Math.max(latest, match.answerDeadlineMs);
  }
  const lastResult = match.results[match.results.length - 1];
  if (lastResult) {
    const evalMs = Date.parse(lastResult.evaluatedAtIso);
    if (Number.isFinite(evalMs)) latest = Math.max(latest, evalMs);
  }
  if (match.completedAtIso) {
    const completedMs = Date.parse(match.completedAtIso);
    if (Number.isFinite(completedMs)) latest = Math.max(latest, completedMs);
  }
  return latest;
}

/** A Daily is paid once per day, even if the file with the matches is lost; any other match once per match. */
export function getMatchPayKey(match: StoredServerMatch): string {
  return match.mode === "daily" && match.dailyDateUtc ? `daily:${match.dailyDateUtc}` : match.matchId;
}

export function isMoreAdvancedMatch(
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
  return getMatchLastActivityMs(candidate) >= getMatchLastActivityMs(existing);
}

/**
 * Local-first dev & single-host home-server store backed by in-memory maps +
 * optional JSON file persistence (`.data/local-state.json`).
 *
 * Uses an exclusive lockfile (`<file>.lock`) with stale-lock recovery,
 * merge-on-write, and atomic temp-file rename so concurrent local instances
 * never silently clobber each other's writes.
 *
 * Production / multi-instance deployments use PostgreSQL via Drizzle
 * (`DATABASE_URL`) behind the same `ServerTriviaStore` interface.
 */
export function createLocalServerStore(
  options: CreateLocalServerStoreOptions = {}
): ServerTriviaStore {
  const persistFilePath =
    options.persistFilePath === undefined
      ? resolveDefaultPersistPath()
      : options.persistFilePath;
  const maxStoredMatches = Math.max(
    1,
    Math.floor(options.maxStoredMatches ?? MAX_STORED_ACTIVE_MATCHES)
  );
  const abandonedMatchInactivityMs = Math.max(
    1,
    Math.floor(options.abandonedMatchInactivityMs ?? ABANDONED_MATCH_INACTIVITY_MS)
  );
  const lockFilePath = persistFilePath ? `${persistFilePath}.lock` : null;

  const matchesMap = new Map<string, StoredServerMatch>();
  const pickCountsMap = new Map<string, number>();
  const reportsById = new Map<string, StoredServerMissingAnswerReport>();
  // Ids another instance may still have on disk. Bounded: an old id coming back is only pruned again.
  const prunedMatchIds = new Set<string>();
  const matchQueues = new Map<string, Promise<void>>();
  const dailyQueues = new Map<string, Promise<void>>();

  function dropMatch(matchId: string): void {
    matchesMap.delete(matchId);
    if (!persistFilePath) return;
    prunedMatchIds.add(matchId);
    if (prunedMatchIds.size > MAX_PRUNED_MATCH_IDS) {
      prunedMatchIds.delete(prunedMatchIds.values().next().value!);
    }
  }

  let lastDiskIno = -1;
  let lastDiskMtimeMs = -1;
  let lastDiskSize = -1;

  function mergePersistedSnapshot(parsed: Partial<LocalPersistedState>): void {
    if (parsed.matches && typeof parsed.matches === "object") {
      for (const [id, rawMatch] of Object.entries(parsed.matches)) {
        if (!rawMatch || typeof rawMatch !== "object" || rawMatch.matchId !== id) {
          continue;
        }
        if (prunedMatchIds.has(id)) {
          continue;
        }
        const normalized: StoredServerMatch = {
          ...rawMatch,
          clientId: rawMatch.clientId ?? null,
          playerSubmittedAnswer:
            rawMatch.playerSubmittedAnswer ??
            (Array.isArray(rawMatch.results)
              ? rawMatch.results.some((r) => !r.timedOut)
              : false),
        };
        const existing = matchesMap.get(id);
        if (!existing || isMoreAdvancedMatch(normalized, existing)) {
          matchesMap.set(id, normalized);
        }
      }
    }
    if (parsed.pickCounts && typeof parsed.pickCounts === "object") {
      for (const [key, count] of Object.entries(parsed.pickCounts)) {
        if (typeof count === "number" && Number.isFinite(count) && count >= 0) {
          const floored = Math.floor(count);
          const existing = pickCountsMap.get(key);
          if (existing === undefined || floored > existing) {
            pickCountsMap.set(key, floored);
          }
        }
      }
    }
    if (Array.isArray(parsed.reports)) {
      for (const report of parsed.reports) {
        if (
          report &&
          typeof report === "object" &&
          typeof report.id === "string" &&
          !reportsById.has(report.id)
        ) {
          reportsById.set(report.id, report);
        }
      }
    }
  }

  function syncFromDisk(force = false): void {
    if (!persistFilePath || !existsSync(persistFilePath)) {
      return;
    }
    try {
      const stat = statSync(persistFilePath);
      if (
        !force &&
        stat.ino === lastDiskIno &&
        stat.mtimeMs === lastDiskMtimeMs &&
        stat.size === lastDiskSize
      ) {
        return;
      }
      const raw = readFileSync(persistFilePath, "utf-8");
      const parsed = JSON.parse(raw) as Partial<LocalPersistedState>;
      mergePersistedSnapshot(parsed);
      lastDiskIno = stat.ino;
      lastDiskMtimeMs = stat.mtimeMs;
      lastDiskSize = stat.size;
    } catch {
      // Corrupt or transient disk state should not crash server startup or reads.
    }
  }

  function withLockedPersist<T>(mutate: () => T): T {
    if (!persistFilePath || !lockFilePath) {
      return mutate();
    }
    const locked = acquireFileLock(lockFilePath) === "acquired";
    try {
      syncFromDisk(true);
      const result = mutate();
      if (!locked) {
        // Another instance is writing. Keep the change in memory; the next save writes it.
        return result;
      }
      try {
        mkdirSync(dirname(persistFilePath), { recursive: true });
        const payload: LocalPersistedState = {
          matches: Object.fromEntries(matchesMap.entries()),
          pickCounts: Object.fromEntries(pickCountsMap.entries()),
          reports: [...reportsById.values()],
        };
        const tmpPath = `${persistFilePath}.${process.pid}.${randomUUID()}.tmp`;
        writeFileSync(tmpPath, JSON.stringify(payload, null, 2), "utf-8");
        renameSync(tmpPath, persistFilePath);
        const stat = statSync(persistFilePath);
        lastDiskIno = stat.ino;
        lastDiskMtimeMs = stat.mtimeMs;
        lastDiskSize = stat.size;
      } catch {
        // Non-fatal in read-only or ephemeral containers; in-memory state remains authoritative.
      }
      return result;
    } finally {
      if (locked) {
        releaseFileLock(lockFilePath);
      }
    }
  }

  // Hydrate initial snapshot on startup.
  syncFromDisk(true);

  function isProtectedMatch(
    match: StoredServerMatch,
    referenceDateUtc: string
  ): boolean {
    if (match.mode === "ranked" && match.rankedWeek) {
      return true;
    }
    return Boolean(
      match.clientId &&
        match.mode === "daily" &&
        match.dailyDateUtc &&
        match.dailyDateUtc >= referenceDateUtc
    );
  }

  function pruneOldMatchesIfNeeded(
    referenceNowMs: number,
    referenceDateUtc: string,
    preserveMatchId?: string
  ): void {
    // 1. Expire abandoned in-progress matches via inactivity policy first.
    for (const match of [...matchesMap.values()]) {
      if (
        match.matchId === preserveMatchId ||
        match.completedAtIso !== null ||
        isProtectedMatch(match, referenceDateUtc)
      ) {
        continue;
      }
      if (referenceNowMs - getMatchLastActivityMs(match) > abandonedMatchInactivityMs) {
        dropMatch(match.matchId);
      }
    }

    if (matchesMap.size <= maxStoredMatches) {
      return;
    }

    // 2. Prune completed history BEFORE touching live in-progress matches.
    const completedCandidates = [...matchesMap.values()]
      .filter(
        (match) =>
          match.matchId !== preserveMatchId &&
          match.completedAtIso !== null &&
          match.coinsPending !== true &&
          !isProtectedMatch(match, referenceDateUtc)
      )
      .sort((a, b) =>
        (a.completedAtIso ?? a.startedAtIso).localeCompare(
          b.completedAtIso ?? b.startedAtIso
        )
      );

    for (const oldest of completedCandidates) {
      if (matchesMap.size <= maxStoredMatches) {
        return;
      }
      dropMatch(oldest.matchId);
    }

    if (matchesMap.size <= maxStoredMatches) {
      return;
    }

    // 3. Only if live matches alone still exceed the cap, evict least-recently-active live matches.
    const liveCandidates = [...matchesMap.values()]
      .filter(
        (match) =>
          match.matchId !== preserveMatchId &&
          match.completedAtIso === null &&
          !isProtectedMatch(match, referenceDateUtc)
      )
      .sort((a, b) => getMatchLastActivityMs(a) - getMatchLastActivityMs(b));

    for (const oldestLive of liveCandidates) {
      if (matchesMap.size <= maxStoredMatches) {
        return;
      }
      dropMatch(oldestLive.matchId);
    }
  }

  function findDailyAttemptLocked(
    clientId: string,
    dailyDateUtc: string
  ): DailyStatus["attempt"] {
    const normalized = clientId.toLowerCase();
    for (const match of matchesMap.values()) {
      if (
        match.mode === "daily" &&
        match.clientId === normalized &&
        match.dailyDateUtc === dailyDateUtc
      ) {
        return { matchId: match.matchId, summary: match.summary };
      }
    }
    return null;
  }

  function buildLocalStore(lockedMatchId?: string): ServerTriviaStore {
    const store: ServerTriviaStore = {
      async getMatch(matchId: string): Promise<StoredServerMatch | null> {
        syncFromDisk();
        return matchesMap.get(matchId) ?? null;
      },

      async saveMatch(match: StoredServerMatch): Promise<void> {
        withLockedPersist(() => {
          prunedMatchIds.delete(match.matchId);
          matchesMap.set(match.matchId, match);
          const referenceNowMs = getMatchLastActivityMs(match);
          const referenceDateUtc = (match.completedAtIso ?? match.startedAtIso).slice(0, 10);
          pruneOldMatchesIfNeeded(referenceNowMs, referenceDateUtc, match.matchId);
        });
      },

      async createMatch(match: StoredServerMatch): Promise<CreateMatchStoreResult> {
        if (match.mode === "daily" && match.clientId && match.dailyDateUtc) {
          const dailyKey = `${match.clientId.toLowerCase()}::${match.dailyDateUtc}`;
          return await enqueueByKey(dailyQueues, dailyKey, async () =>
            withLockedPersist<CreateMatchStoreResult>(() => {
              const existing = findDailyAttemptLocked(
                match.clientId!,
                match.dailyDateUtc!
              );
              if (existing) {
                return { created: false, existingDaily: existing };
              }
              prunedMatchIds.delete(match.matchId);
              matchesMap.set(match.matchId, match);
              const referenceNowMs = getMatchLastActivityMs(match);
              const referenceDateUtc = (match.completedAtIso ?? match.startedAtIso).slice(0, 10);
              pruneOldMatchesIfNeeded(referenceNowMs, referenceDateUtc, match.matchId);
              return { created: true };
            })
          );
        }

        await store.saveMatch(match);
        return { created: true };
      },

      async withMatch<T>(
        matchId: string,
        fn: (tx: ServerTriviaStore) => Promise<T>
      ): Promise<T> {
        if (lockedMatchId === matchId) {
          return await fn(store);
        }
        return await enqueueByKey(matchQueues, matchId, async () =>
          fn(buildLocalStore(matchId))
        );
      },

      async getDailyAttempt(clientId, dailyDateUtc) {
        syncFromDisk();
        return findDailyAttemptLocked(clientId, dailyDateUtc);
      },

      async listRecentPromptIds(clientId, mode, matchCount) {
        syncFromDisk();
        const normalized = clientId.toLowerCase();
        return [...matchesMap.values()]
          .filter((match) => match.clientId === normalized && match.mode === mode)
          .reverse()
          .slice(0, matchCount)
          .flatMap((match) => match.promptIds);
      },

      async listCompletedSummaries(clientId, limit = 5): Promise<readonly MatchSummary[]> {
        syncFromDisk();
        const safeLimit = Math.max(
          0,
          Math.min(MAX_STORED_RECENT_MATCHES, Math.floor(limit))
        );
        if (safeLimit === 0) {
          return [];
        }
        const normalized = clientId.toLowerCase();
        const completed: MatchSummary[] = [];
        for (const match of matchesMap.values()) {
          if (match.clientId === normalized && match.summary && !match.leftEarly) {
            completed.push(match.summary);
          }
        }
        completed.sort((a, b) =>
          b.completedAtIso.localeCompare(a.completedAtIso)
        );
        return completed.slice(0, safeLimit);
      },

      async getPickCount(
        promptId: string,
        normalizedCanonical: string,
        baseline: number
      ): Promise<number> {
        syncFromDisk();
        const key = makePickKey(promptId, normalizedCanonical);
        const stored = pickCountsMap.get(key);
        return stored !== undefined ? stored : Math.max(0, baseline);
      },

      async getPickCountsByPromptIds(
        promptIds: readonly string[]
      ): Promise<ReadonlyMap<string, ReadonlyMap<string, number>>> {
        syncFromDisk();
        const wanted = new Set(promptIds);
        const result = new Map<string, Map<string, number>>();
        if (wanted.size === 0) {
          return result;
        }
        for (const [key, count] of pickCountsMap.entries()) {
          const separatorIdx = key.indexOf("::");
          if (separatorIdx <= 0) continue;
          const promptId = key.slice(0, separatorIdx);
          if (!wanted.has(promptId)) continue;
          const normalizedCanonical = key.slice(separatorIdx + 2);
          let byCanonical = result.get(promptId);
          if (!byCanonical) {
            byCanonical = new Map<string, number>();
            result.set(promptId, byCanonical);
          }
          byCanonical.set(normalizedCanonical, count);
        }
        return result;
      },

      async incrementPickCount(
        promptId: string,
        normalizedCanonical: string,
        baseline: number
      ): Promise<number> {
        return withLockedPersist(() => {
          const key = makePickKey(promptId, normalizedCanonical);
          const current = pickCountsMap.get(key) ?? Math.max(0, baseline);
          const next = current + 1;
          pickCountsMap.set(key, next);
          return next;
        });
      },

      async saveMissingAnswerReport(report: StoredServerMissingAnswerReport): Promise<void> {
        withLockedPersist(() => {
          reportsById.set(report.id, report);
        });
      },

      async listMissingAnswerReports(): Promise<readonly StoredServerMissingAnswerReport[]> {
        syncFromDisk();
        return [...reportsById.values()];
      },

      async listPendingCoinMatches(clientId: string): Promise<readonly PendingCoinMatch[]> {
        syncFromDisk();
        const normalized = clientId.toLowerCase();
        const pending: PendingCoinMatch[] = [];
        for (const match of matchesMap.values()) {
          if (
            match.clientId === normalized &&
            match.coinsPending === true &&
            match.summary &&
            match.summary.shoozCoinsEarned > 0
          ) {
            pending.push({
              matchId: match.matchId,
              coins: match.summary.shoozCoinsEarned,
              payKey: getMatchPayKey(match),
            });
          }
        }
        return pending;
      },

      async clearMatchCoinsPending(matchId: string): Promise<void> {
        await store.withMatch(matchId, async () => {
          withLockedPersist(() => {
            const match = matchesMap.get(matchId);
            if (!match || !match.coinsPending) return;
            matchesMap.set(matchId, { ...match, coinsPending: false });
          });
        });
      },

      async listPlayedUnfinishedMatchIds(clientId: string): Promise<readonly string[]> {
        syncFromDisk();
        const normalized = clientId.toLowerCase();
        return [...matchesMap.values()]
          .filter(
            (match) =>
              match.clientId === normalized &&
              !match.summary &&
              match.results.length === match.promptIds.length
          )
          .map((match) => match.matchId);
      },
    };
    return store;
  }

  return buildLocalStore();
}

/**
 * Deterministic 32-bit FNV-1a hash + Mulberry32 PRNG for Daily Challenge packs.
 */
function hashSeedString(seed: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffleWithRng<T>(items: readonly T[], rng: () => number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = copy[i]!;
    copy[i] = copy[j]!;
    copy[j] = tmp;
  }
  return copy;
}

/** Festive questions in a Casual match of the winter theme. */
const FESTIVE_SLOTS = 2;

function isFestivePrompt(prompt: CuratedPromptRecord): boolean {
  return (
    prompt.festivePool === true ||
    prompt.category === "christmas_special" ||
    prompt.packId.toLowerCase().includes("christmas") ||
    prompt.packId.toLowerCase().includes("festive")
  );
}

function getDailyClockInfo(nowMs: number): Omit<DailyStatus, "attempt"> {
  const serverDailyDateUtc = getUtcDateKey(nowMs);
  return {
    serverDailyDateUtc,
    dailyNumber: getDailyNumber(serverDailyDateUtc),
    nextResetAtUtcIso: new Date(getNextUtcMidnightMs(nowMs)).toISOString(),
  };
}

export function parseOptionalClientId(value: unknown): string | null {
  if (value === undefined) {
    return null;
  }
  if (typeof value !== "string" || !DEVICE_ID_PATTERN.test(value)) {
    throw new TriviaServiceError(400, "INVALID_CLIENT_ID", "clientId must be a device UUID.");
  }
  return value.toLowerCase();
}

function computeCommunityPickPercentage(
  pickCount: number,
  totalPicks: number
): number | null {
  if (totalPicks <= 0 || pickCount <= 0) {
    return null;
  }
  const rawPct = (pickCount / totalPicks) * 100;
  if (rawPct > 0 && rawPct < 0.1) {
    // Preserve sub-0.1% signal so UI renders "Picked by under 0.1% of players"
    return 0.05;
  }
  return Number(rawPct.toFixed(1));
}

export interface CreateServerMatchInput {
  readonly mode: GameMode;
  readonly theme?: ThemeId;
  readonly topic?: QuestionTopic;
  readonly equippedSkinId?: string | null;
  readonly dailyDateUtc?: string | null;
  readonly clientDailyDateUtc?: string | null;
  readonly clientId?: string;
  readonly recentPromptIds?: readonly string[];
  readonly packId?: string;
  /** Caller identity kind when invoked outside `runWithResolvedPlayer` (tests/scripts). */
  readonly callerKind?: ResolvedPlayer["kind"];
}

export interface CreateServerMatchResponse {
  readonly matchId: string;
  readonly mode: GameMode;
  readonly theme: ThemeId;
  readonly topic?: QuestionTopic;
  readonly equippedSkinId: string | null;
  readonly skinBonusActive: boolean;
  readonly prompts: readonly TriviaPromptPublic[];
  readonly currentPromptIndex: number;
  readonly totalPrompts: number;
  /** The server clock when this response was built, so clients can tell how much time is left. */
  readonly serverNowIso: string;
  readonly previewEndsAtIso: string;
  readonly answerDeadlineIso: string;
  readonly answerDurationMs: number;
  readonly dailyDateUtc: string | null;
  readonly dailyNumber: number | null;
  readonly nextResetAtUtcIso: string | null;
  readonly startedAtIso: string;
  readonly resumes: number;
}

export interface ResumeServerMatchResponse extends CreateServerMatchResponse {
  /** Every prompt already played. As long as `prompts` once the match only needs completing. */
  readonly results: readonly AnswerEvaluationResult[];
}

export interface AdvancePromptResponse {
  readonly matchId: string;
  readonly currentPromptIndex: number;
  /** The newly active prompt so one-at-a-time modes never send future prompts upfront. */
  readonly prompt: TriviaPromptPublic;
  /** The server clock when this response was built, so clients can tell how much time is left. */
  readonly serverNowIso: string;
  readonly previewEndsAtIso: string;
  readonly answerDeadlineIso: string;
  readonly answerDurationMs: number;
}

export interface AdvancePromptOptions {
  readonly fromPromptIndex?: number;
}

export interface EvaluateServerAnswerInput {
  readonly promptId: string;
  readonly rawInput: string;
  readonly timedOut?: boolean;
  readonly animationId?: string;
}

export interface CompleteServerMatchResponse {
  readonly summary: MatchSummary;
  readonly rareExamples: Readonly<Record<string, PostMatchRareExample>>;
}

export interface ServerEntitiesResponse {
  readonly entities: readonly AutocompleteEntity[];
  readonly isSyntheticFallback: boolean;
}

export interface CloseOverdueRankedMatchesOptions {
  readonly batchSize?: number;
  readonly nowMs?: number;
}

export interface CloseOverdueRankedMatchesResult {
  readonly closedCount: number;
  /** Locked just now, or damaged. The next run tries them again. */
  readonly failedCount: number;
  /** Matches whose own data does not allow an end. Waiting does not help them. */
  readonly damagedMatchIds: readonly string[];
}

export interface ServerTriviaService {
  getEntities(category?: PromptCategory): ServerEntitiesResponse;
  getDailyPack(dailyDateUtc: string): readonly TriviaPromptPublic[];
  getDailyStatus(clientId?: string): Promise<DailyStatus>;
  getRankedStatus(playerId: string): Promise<RankedStatus>;
  closeOverdueRankedMatches(
    options?: CloseOverdueRankedMatchesOptions
  ): Promise<CloseOverdueRankedMatchesResult>;
  getPromptById(promptId: string): TriviaPromptPublic | null;
  createMatch(input: CreateServerMatchInput): Promise<CreateServerMatchResponse>;
  getMatchPublicState(matchId: string, clientId?: string): Promise<MatchState | null>;
  listRecentMatches(limit?: number, clientId?: string): Promise<readonly MatchSummary[]>;
  advancePrompt(
    matchId: string,
    clientId?: string,
    options?: AdvancePromptOptions
  ): Promise<AdvancePromptResponse>;
  resumeMatch(matchId: string, clientId?: string): Promise<ResumeServerMatchResponse>;
  evaluateAnswer(
    matchId: string,
    input: EvaluateServerAnswerInput,
    clientId?: string
  ): Promise<AnswerEvaluationResult>;
  requestHint(
    matchId: string,
    promptId: string,
    clientId?: string
  ): Promise<MatchHintPayload | null>;
  getPostMatchRareExamples(
    mode: GameMode,
    promptIds: readonly string[]
  ): Promise<Readonly<Record<string, PostMatchRareExample>>>;
  completeMatch(
    matchId: string,
    options?: CompleteMatchOptions,
    clientId?: string
  ): Promise<CompleteServerMatchResponse>;
  /** Completes and pays matches whose last request was lost on the way. */
  settlePlayedMatches(clientId: string): Promise<void>;
  reportMissingAnswer(
    input: MissingAnswerReportInput,
    clientId?: string
  ): Promise<{
    readonly ok: true;
    readonly id: string;
  }>;
}

export interface CreateServerTriviaServiceOptions {
  readonly dataset?: LoadedTriviaDataset;
  readonly store?: ServerTriviaStore;
  readonly wallet?: WalletService;
  readonly skins?: readonly SkinDefinition[];
  readonly now?: Date | (() => number);
  readonly rng?: () => number;
}

export function createServerTriviaService(
  options: CreateServerTriviaServiceOptions = {}
): ServerTriviaService {
  const dataset = options.dataset ?? loadCuratedDataset();
  const store = options.store ?? createLocalServerStore();
  const wallet = options.wallet;
  if (wallet) {
    wallet.attachPendingCoinsSource(store);
  }
  const skins = options.skins ?? SKIN_ROSTER;
  const injectedClock = options.now;
  const now = typeof injectedClock === "function"
    ? injectedClock
    : () => injectedClock?.getTime() ?? Date.now();
  const rng = options.rng ?? (() => Math.random());

  const promptById = new Map(dataset.prompts.map((p) => [p.id, p]));
  const shortNames = createShortNameIndex(dataset.entities);
  const skinById = new Map(skins.map((s) => [s.id, s]));

  function resolveSkin(skinId: string | null): SkinDefinition | null {
    if (!skinId) {
      return null;
    }
    return skinById.get(skinId) ?? null;
  }

  function selectDailyPrompts(dailyDateUtc: string): readonly CuratedPromptRecord[] {
    const targetCount = Math.min(
      MATCH_CONFIG.promptsPerMatch,
      dataset.prompts.length
    );

    // 1. Honor any explicitly scheduled prompts for this exact UTC date first.
    const scheduled = dataset.prompts
      .filter((p) => p.scheduledDate === dailyDateUtc)
      .sort((a, b) => a.id.localeCompare(b.id, "en"));

    if (scheduled.length >= targetCount) {
      return scheduled.slice(0, targetCount);
    }

    const chosen: CuratedPromptRecord[] = [...scheduled];
    const chosenIds = new Set(chosen.map((p) => p.id));

    const dailyPool = dataset.prompts.filter(
      (p) => !chosenIds.has(p.id) && p.modePools.includes("daily")
    );
    const fallbackPool = dataset.prompts.filter((p) => !chosenIds.has(p.id));
    const effectivePool =
      dailyPool.length >= targetCount - chosen.length ? dailyPool : fallbackPool;

    // Sort canonically before deterministic shuffle so ordering never depends on file layout.
    const canonicalSorted = [...effectivePool].sort((a, b) =>
      a.id.localeCompare(b.id, "en")
    );
    const seededRng = createMulberry32(
      // "fk" is from the old game name. Changing it would change the questions of every Daily.
      hashSeedString(`fk-daily-v1:${dailyDateUtc}`)
    );
    const shuffled = shuffleWithRng(canonicalSorted, seededRng);

    // Prefer category variety when selecting from a large pool.
    const usedCategories = new Set(chosen.map((p) => p.category));
    const remaining: CuratedPromptRecord[] = [];
    for (const candidate of shuffled) {
      if (chosen.length >= targetCount) {
        break;
      }
      if (!usedCategories.has(candidate.category)) {
        chosen.push(candidate);
        usedCategories.add(candidate.category);
      } else {
        remaining.push(candidate);
      }
    }

    for (const candidate of remaining) {
      if (chosen.length >= targetCount) {
        break;
      }
      chosen.push(candidate);
    }

    return chosen;
  }

  function getTodayDailyPromptIds(referenceMs = now()): ReadonlySet<string> {
    return new Set(
      selectDailyPrompts(getUtcDateKey(referenceMs)).map((prompt) => prompt.id)
    );
  }

  function groupLongestUnseenFirst(
    pool: readonly CuratedPromptRecord[],
    seenAgeByPromptId: ReadonlyMap<string, number>
  ): readonly (readonly CuratedPromptRecord[])[] {
    if (pool.length === 0) {
      return [];
    }
    const buckets = new Map<number, CuratedPromptRecord[]>();
    for (const prompt of pool) {
      const age = seenAgeByPromptId.get(prompt.id) ?? Number.POSITIVE_INFINITY;
      let bucket = buckets.get(age);
      if (!bucket) {
        bucket = [];
        buckets.set(age, bucket);
      }
      bucket.push(prompt);
    }
    const agesDesc = [...buckets.keys()].sort((a, b) => b - a);
    return agesDesc.map((age) => shuffleWithRng(buckets.get(age)!, rng));
  }

  async function selectPoolPrompts(
    mode: Exclude<GameMode, "daily">,
    theme: ThemeId,
    packId: string | undefined,
    clientId: string | null,
    recentPromptIds: readonly string[] = [],
    topic: QuestionTopic = DEFAULT_QUESTION_TOPIC
  ): Promise<readonly CuratedPromptRecord[]> {
    const targetCount = Math.min(
      MATCH_CONFIG.promptsPerMatch,
      dataset.prompts.length
    );
    const todayDailyIds = getTodayDailyPromptIds();
    const modePool = dataset.prompts.filter((p) => p.modePools.includes(mode));
    const targetEntityType =
      mode === "casual" ? QUESTION_TOPIC_METADATA[topic].answerEntityType : null;

    let effectivePool: readonly CuratedPromptRecord[];
    if (targetEntityType !== null) {
      const topicPool = modePool.filter(
        (p) => p.answerEntityType === targetEntityType
      );
      const nonDailyTopicPool = topicPool.filter((p) => !todayDailyIds.has(p.id));
      if (nonDailyTopicPool.length < MATCH_CONFIG.promptsPerMatch) {
        throw new TriviaServiceError(
          409,
          "TOPIC_UNAVAILABLE",
          `Not enough ${QUESTION_TOPIC_METADATA[topic].label} questions are available right now.`
        );
      }
      effectivePool = nonDailyTopicPool;
    } else {
      const nonDailyModePool = modePool.filter((p) => !todayDailyIds.has(p.id));
      const nonDailyAllPool = dataset.prompts.filter((p) => !todayDailyIds.has(p.id));
      // Anti-spoiler invariant: exclude today's Daily prompts from Casual/Ranked whenever enough non-Daily prompts exist.
      effectivePool =
        nonDailyModePool.length >= targetCount
          ? nonDailyModePool
          : nonDailyAllPool.length >= targetCount
            ? nonDailyAllPool
            : modePool.length >= targetCount
              ? modePool
              : dataset.prompts;
    }

    const serverHistory =
      mode === "casual" && clientId
        ? await store.listRecentPromptIds(
            clientId,
            "casual",
            MAX_STORED_RECENT_MATCHES
          )
        : [];
    const clientHistory =
      mode === "casual"
        ? recentPromptIds.slice(
            0,
            MAX_STORED_RECENT_MATCHES * MATCH_CONFIG.promptsPerMatch
          )
        : [];

    // Build recency age map (0 = most recent match, larger = seen longer ago, absent = unseen).
    // Authoritative server history takes precedence over client-supplied history.
    const seenAgeByPromptId = new Map<string, number>();
    for (let i = 0; i < serverHistory.length; i += 1) {
      const id = serverHistory[i]!;
      if (!seenAgeByPromptId.has(id)) {
        seenAgeByPromptId.set(id, Math.floor(i / MATCH_CONFIG.promptsPerMatch));
      }
    }
    const serverMatchOffset = Math.ceil(
      serverHistory.length / MATCH_CONFIG.promptsPerMatch
    );
    for (let i = 0; i < clientHistory.length; i += 1) {
      const id = clientHistory[i]!;
      if (!seenAgeByPromptId.has(id)) {
        seenAgeByPromptId.set(
          id,
          serverMatchOffset + Math.floor(i / MATCH_CONFIG.promptsPerMatch)
        );
      }
    }

    const normalizedPack = packId?.trim().toLowerCase();
    const ageGroups = groupLongestUnseenFirst(effectivePool, seenAgeByPromptId);
    const chosen: CuratedPromptRecord[] = [];

    if (theme === "christmas" && targetEntityType !== null && !normalizedPack) {
      // D6: Focused topics never reserve or force festive slots; matching festive prompts
      // join naturally longest-unseen first, capped at 2 while non-festive prompts remain.
      const deferredFestive: CuratedPromptRecord[] = [];
      let festivePicked = 0;
      for (const group of ageGroups) {
        if (chosen.length >= targetCount) break;
        for (const prompt of group) {
          if (chosen.length >= targetCount) break;
          if (isFestivePrompt(prompt)) {
            if (festivePicked < FESTIVE_SLOTS) {
              chosen.push(prompt);
              festivePicked += 1;
            } else {
              deferredFestive.push(prompt);
            }
          } else {
            chosen.push(prompt);
          }
        }
      }
      if (chosen.length < targetCount) {
        chosen.push(...deferredFestive.slice(0, targetCount - chosen.length));
      }
    } else {
      // Walk longest-unseen age groups first; freshness takes precedence over festive priority.
      for (const group of ageGroups) {
        if (chosen.length >= targetCount) {
          break;
        }
        const remainingCount = targetCount - chosen.length;
        let preferred: CuratedPromptRecord[] = [];
        if (normalizedPack) {
          preferred = group
            .filter(
              (prompt) =>
                prompt.packId.toLowerCase() === normalizedPack ||
                (normalizedPack === "christmas" && isFestivePrompt(prompt))
            )
            .slice(0, remainingCount);
        } else if (theme === "christmas") {
          const festiveSlots = Math.max(
            0,
            FESTIVE_SLOTS - chosen.filter(isFestivePrompt).length
          );
          preferred = group
            .filter(isFestivePrompt)
            .slice(0, Math.min(festiveSlots, remainingCount));
        }
        const preferredIds = new Set(preferred.map(({ id }) => id));
        const others = group.filter(({ id }) => !preferredIds.has(id));
        // In the winter theme a third festive question only fills a hole.
        const rest =
          theme === "christmas" && !normalizedPack
            ? [
                ...others.filter((prompt) => !isFestivePrompt(prompt)),
                ...others.filter(isFestivePrompt),
              ]
            : others;
        chosen.push(
          ...preferred,
          ...rest.slice(0, remainingCount - preferred.length)
        );
      }
    }

    // Shuffle final selection so festive prompts aren't always prompts 1..2
    return shuffleWithRng(chosen, rng);
  }

  /** When a shared surname fits two answers, the easier one counts. */
  function findByShortName(prompt: CuratedPromptRecord, normalizedInput: string) {
    const names = shortNames.resolve(prompt.answerEntityType, normalizedInput, prompt.context);
    return prompt.answers
      .filter(({ canonicalName }) => names.includes(canonicalName))
      .sort((a, b) => a.basePoints - b.basePoints)[0];
  }

  async function requireMatch(
    targetStore: ServerTriviaStore,
    matchId: string
  ): Promise<StoredServerMatch> {
    const match = await targetStore.getMatch(matchId);
    if (!match) {
      throw new TriviaServiceError(
        404,
        "MATCH_NOT_FOUND",
        `Match "${matchId}" was not found.`
      );
    }
    return match;
  }

  function throwDailyConflict(
    existing: NonNullable<DailyStatus["attempt"]>
  ): never {
    if (!existing.summary) {
      throw new TriviaServiceError(
        409,
        "DAILY_IN_PROGRESS",
        "You already have today's Daily in progress.",
        {
          matchId: existing.matchId,
          existingMatchId: existing.matchId,
        }
      );
    }
    throw new TriviaServiceError(
      409,
      "DAILY_ALREADY_PLAYED",
      "You've already played today's Daily.",
      {
        matchId: existing.matchId,
        existingMatchId: existing.matchId,
        summary: existing.summary,
      }
    );
  }

  function isOnePromptAtATime(mode: GameMode): boolean {
    return mode === "daily" || mode === "ranked";
  }

  function getShownPromptCount(match: StoredServerMatch): number {
    if (match.completedAtIso !== null && typeof match.shownPromptCount === "number") {
      return Math.min(match.promptIds.length, Math.max(0, match.shownPromptCount));
    }
    if (!isOnePromptAtATime(match.mode)) {
      return match.promptIds.length;
    }
    return Math.min(
      match.promptIds.length,
      Math.max(match.currentPromptIndex + 1, match.results.length)
    );
  }

  function isRankedOverdueMs(startedAtMs: number, referenceNowMs: number): boolean {
    return (
      Number.isFinite(startedAtMs) &&
      referenceNowMs >= startedAtMs + RANKED_RULES.matchLifetimeMs
    );
  }

  function isRankedMatchOverdue(
    match: StoredServerMatch,
    referenceNowMs: number
  ): boolean {
    if (
      match.mode !== "ranked" ||
      !match.rankedWeek ||
      match.completedAtIso ||
      match.summary
    ) {
      return false;
    }
    return isRankedOverdueMs(Date.parse(match.startedAtIso), referenceNowMs);
  }

  function sortOldestFirstWithRandomTies<T>(
    items: readonly T[],
    getPrimaryMs: (item: T) => number,
    getSecondarySeq: (item: T) => number
  ): T[] {
    // Pre-shuffle so ties in timestamp/seq are broken uniformly at random, not by dataset order.
    return shuffleWithRng(items, rng).sort((a, b) => {
      const msDiff = getPrimaryMs(a) - getPrimaryMs(b);
      if (msDiff !== 0) return msDiff;
      return getSecondarySeq(a) - getSecondarySeq(b);
    });
  }

  function selectRankedPrompts(
    history: readonly RankedPromptHistoryEntry[],
    nowMs: number
  ): readonly CuratedPromptRecord[] {
    const targetCount = Math.min(
      MATCH_CONFIG.promptsPerMatch,
      dataset.prompts.length
    );
    const rankedPool = dataset.prompts.filter((p) => p.modePools.includes("ranked"));
    const pool = rankedPool.length >= targetCount ? rankedPool : dataset.prompts;
    const todayDailyIds = getTodayDailyPromptIds(nowMs);
    const historyById = new Map(history.map((entry) => [entry.promptId, entry]));

    const nonDailyNonWeek: CuratedPromptRecord[] = [];
    const nonDailyThisWeek: CuratedPromptRecord[] = [];
    const dailyNonWeek: CuratedPromptRecord[] = [];
    const dailyThisWeek: CuratedPromptRecord[] = [];

    for (const prompt of pool) {
      const hist = historyById.get(prompt.id);
      const isDaily = todayDailyIds.has(prompt.id);
      const isThisWeek = hist !== undefined && hist.weekRankedMs !== null;
      if (!isDaily && !isThisWeek) {
        nonDailyNonWeek.push(prompt);
      } else if (!isDaily && isThisWeek) {
        nonDailyThisWeek.push(prompt);
      } else if (isDaily && !isThisWeek) {
        dailyNonWeek.push(prompt);
      } else {
        dailyThisWeek.push(prompt);
      }
    }

    // 1. Primary: never had in any mode (random), then longest time since last had.
    const unseenPrimary = shuffleWithRng(
      nonDailyNonWeek.filter((p) => !historyById.has(p.id)),
      rng
    );
    const seenPrimary = sortOldestFirstWithRandomTies(
      nonDailyNonWeek.filter((p) => historyById.has(p.id)),
      (p) => historyById.get(p.id)!.lastSeenMs,
      (p) => historyById.get(p.id)!.lastSeenSeq
    );

    // 2. Fallback 1 (small bank): drop oldest exclusions of this week first.
    const weekFallback = sortOldestFirstWithRandomTies(
      nonDailyThisWeek,
      (p) => historyById.get(p.id)!.weekRankedMs!,
      (p) => historyById.get(p.id)!.weekRankedSeq ?? 0
    );

    // 3. Fallback 2 (very small bank): today's Daily last (unseen -> oldest -> oldest this week).
    const dailyUnseen = shuffleWithRng(
      dailyNonWeek.filter((p) => !historyById.has(p.id)),
      rng
    );
    const dailySeen = sortOldestFirstWithRandomTies(
      dailyNonWeek.filter((p) => historyById.has(p.id)),
      (p) => historyById.get(p.id)!.lastSeenMs,
      (p) => historyById.get(p.id)!.lastSeenSeq
    );
    const dailyWeekFallback = sortOldestFirstWithRandomTies(
      dailyThisWeek,
      (p) => historyById.get(p.id)!.weekRankedMs!,
      (p) => historyById.get(p.id)!.weekRankedSeq ?? 0
    );

    const ordered = [
      ...unseenPrimary,
      ...seenPrimary,
      ...weekFallback,
      ...dailyUnseen,
      ...dailySeen,
      ...dailyWeekFallback,
    ];
    return shuffleWithRng(ordered.slice(0, targetCount), rng);
  }

  async function settleCoinPayment(item: ClosedRankedCoinItem | null): Promise<void> {
    if (!item || !wallet || item.coins <= 0) {
      return;
    }
    try {
      await wallet.creditMatchCoins(item.clientId, item.payKey, item.coins);
      await store.clearMatchCoinsPending(item.matchId);
    } catch {
      // Leave coinsPending set so a later retry or wallet read settles it.
    }
  }

  async function finishMatchInTx(
    tx: ServerTriviaStore,
    initialMatch: StoredServerMatch,
    nowMs: number,
    forceForfeit: boolean
  ): Promise<{
    readonly summary: MatchSummary;
    readonly mode: GameMode;
    readonly promptIds: readonly string[];
    readonly shownPromptCount: number;
    readonly coinItem: ClosedRankedCoinItem | null;
  }> {
    // The clock of an open Ranked question ran out by itself: that is an answer missed, not one given up.
    let match =
      initialMatch.mode === "ranked" && !initialMatch.summary
        ? recordExpiredPrompt(initialMatch, nowMs)
        : initialMatch;
    // Nothing is left to give up once every prompt is answered: that is a finished match.
    const forfeit =
      forceForfeit && match.results.length < match.promptIds.length;

    // Auto-record the final prompt's timeout miss if its authoritative deadline + tolerance elapsed.
    if (
      !match.summary &&
      !forfeit &&
      match.results.length === match.promptIds.length - 1 &&
      match.currentPromptIndex === match.promptIds.length - 1 &&
      nowMs > match.answerDeadlineMs + MATCH_CONFIG.serverLatencyToleranceMs
    ) {
      const finalPromptId = match.promptIds[match.currentPromptIndex];
      if (finalPromptId) {
        const { result, nextState } = buildMiss(
          finalPromptId,
          match.currentPromptIndex,
          match.animationSelector,
          new Date(nowMs).toISOString(),
          "",
          true
        );
        match = {
          ...match,
          animationSelector: nextState,
          results: [...match.results, result],
        };
      }
    }

    if (
      !match.summary &&
      !forfeit &&
      match.results.length !== match.promptIds.length
    ) {
      throw new TriviaServiceError(
        409,
        "MATCH_INCOMPLETE",
        "Complete all 7 prompts before finishing the match."
      );
    }

    if (match.summary) {
      return {
        summary: match.summary,
        mode: match.mode,
        promptIds: match.promptIds,
        shownPromptCount: getShownPromptCount(match),
        coinItem:
          match.coinsPending === true &&
          wallet &&
          match.clientId &&
          match.summary.shoozCoinsEarned > 0
            ? {
                clientId: match.clientId,
                matchId: match.matchId,
                payKey: getMatchPayKey(match),
                coins: match.summary.shoozCoinsEarned,
              }
            : null,
      };
    }

    const shownPromptCount =
      forfeit && !isOnePromptAtATime(match.mode)
        ? Math.min(match.promptIds.length, match.results.length)
        : getShownPromptCount(match);
    // Rule: a match where the player never submitted an answer then quits = forfeit without answers (0 coins, no streak).
    const hasSubmittedAnswer =
      match.playerSubmittedAnswer ?? match.results.some((r) => !r.timedOut);
    const forfeitedWithoutAnswers = forfeit && !hasSubmittedAnswer;
    const completedAllPrompts =
      !forfeit && match.results.length === match.promptIds.length;
    const coinReward = forfeitedWithoutAnswers
      ? {
          baseCoins: 0,
          dailyBonusCoins: 0,
          skinBonusCoins: 0,
          totalCoins: 0,
          bonusPercent: 0,
        }
      : calculateShoozCoinsReward(
          match.mode,
          match.baseScore,
          resolveSkin(match.equippedSkinId),
          { completedAllPrompts, hasSubmittedAnswer }
        );
    const shoozCoinsEarned = coinReward.totalCoins;
    const shoozCoinsDailyBonus =
      coinReward.dailyBonusCoins > 0 ? coinReward.dailyBonusCoins : undefined;
    const shoozCoinsSkinBonus = coinReward.skinBonusCoins || undefined;
    const completedAtIso = new Date(nowMs).toISOString();
    const results = [...match.results];
    let animationSelector = match.animationSelector;
    if (forfeit) {
      const hideUnseen = isOnePromptAtATime(match.mode);
      for (let idx = results.length; idx < match.promptIds.length; idx += 1) {
        const resultPromptId =
          hideUnseen && idx >= shownPromptCount
            ? `unseen-${idx}`
            : match.promptIds[idx]!;
        const { result, nextState } = buildMiss(
          resultPromptId,
          idx,
          animationSelector,
          completedAtIso
        );
        results.push(result);
        animationSelector = nextState;
      }
    }

    let rankedResult: RankedMatchResult | undefined;
    let rankedRatingBefore: number | null | undefined = match.rankedRatingBefore;
    let rankedRatingAfter: number | null | undefined = match.rankedRatingAfter;

    if (
      match.mode === "ranked" &&
      match.rankedWeek &&
      match.clientId &&
      tx.ranked
    ) {
      const applied = await tx.ranked.applyRankedFinish({
        playerId: match.clientId,
        matchId: match.matchId,
        weekId: match.rankedWeek,
        baseScore: match.baseScore,
        answered: hasSubmittedAnswer,
        completedAtMs: nowMs,
      });
      rankedResult = applied.rankedResult;
      rankedRatingBefore = applied.ratingBefore;
      rankedRatingAfter = applied.ratingAfter;
    }

    const summary: MatchSummary = {
      matchId: match.matchId,
      mode: match.mode,
      ...(match.mode === "casual" && match.topic !== undefined
        ? { topic: match.topic }
        : {}),
      totalPrompts: match.promptIds.length,
      correctCount: results.filter((r) => r.isCorrect).length,
      baseScore: match.baseScore,
      skinBonusScore: match.skinBonusScore,
      totalScore: match.totalScore,
      maxBaseScore:
        match.promptIds.length * MATCH_CONFIG.maxBasePointsPerPrompt,
      skinBonusActive: match.skinBonusActive,
      equippedSkinId: match.equippedSkinId,
      shoozCoinsEarned,
      ...(shoozCoinsDailyBonus !== undefined ? { shoozCoinsDailyBonus } : {}),
      ...(shoozCoinsSkinBonus !== undefined ? { shoozCoinsSkinBonus } : {}),
      ...(forfeitedWithoutAnswers ? { forfeitedWithoutAnswers } : {}),
      ...(rankedResult ? { ranked: rankedResult } : {}),
      gachaTicketsEarned: 0,
      results,
      dailyDateUtc: match.dailyDateUtc,
      completedAtIso,
    };

    // Save first with the coins still owed: if anything stops here, the next wallet read pays them.
    const owesCoins = Boolean(wallet && match.clientId && shoozCoinsEarned > 0);
    await tx.saveMatch({
      ...match,
      results,
      animationSelector,
      completedAtIso,
      summary,
      shownPromptCount,
      ...(rankedRatingBefore !== undefined ? { rankedRatingBefore } : {}),
      ...(rankedRatingAfter !== undefined ? { rankedRatingAfter } : {}),
      // Leaving a Daily or a Ranked match counts, so it stays among the played ones.
      ...(forfeit && match.mode === "casual" ? { leftEarly: true } : {}),
      ...(owesCoins ? { coinsPending: true } : {}),
    });

    return {
      summary,
      mode: match.mode,
      promptIds: match.promptIds,
      shownPromptCount,
      coinItem:
        owesCoins && match.clientId
          ? {
              clientId: match.clientId,
              matchId: match.matchId,
              payKey: getMatchPayKey(match),
              coins: shoozCoinsEarned,
            }
          : null,
    };
  }

  async function closeRankedMatchIfOverdue(
    matchId: string,
    referenceNowMs: number,
    onDamaged?: () => void
  ): Promise<boolean> {
    const closed = await store.withMatch(matchId, async (tx) => {
      const stored = await tx.getMatch(matchId);
      if (!stored || !isRankedMatchOverdue(stored, referenceNowMs)) {
        return null;
      }
      try {
        return await finishMatchInTx(tx, stored, referenceNowMs, true);
      } catch (error) {
        // Locks and lost connections are service errors already; anything else is the match itself.
        // Told here, because the store turns every error that leaves the transaction into a service error.
        if (!isTriviaServiceError(error)) onDamaged?.();
        throw error;
      }
    });
    if (!closed) return false;
    await settleCoinPayment(closed.coinItem);
    return true;
  }

  async function lazilyCloseOverdueRankedMatch(
    playerId: string,
    referenceNowMs: number
  ): Promise<boolean> {
    if (!store.ranked) {
      return false;
    }
    const open = await store.ranked.getOpenRankedMatch(playerId);
    if (!open || !isRankedOverdueMs(open.startedAtMs, referenceNowMs)) {
      return false;
    }
    return await closeRankedMatchIfOverdue(open.matchId, referenceNowMs);
  }

  function assertMatchAccess(match: StoredServerMatch, clientId?: string): void {
    const activeCtx = getActivePlayerContext();
    // Before PB11 guests could play Ranked. Those matches have no week and stay theirs.
    if (match.mode === "ranked" && match.rankedWeek && activeCtx && activeCtx.kind !== "account") {
      throw new TriviaServiceError(
        403,
        "FORBIDDEN",
        "This account cannot access the match."
      );
    }
    const allowed = match.clientId
      ? match.clientId === clientId?.toLowerCase()
      : match.mode === "casual";
    if (!allowed) {
      throw new TriviaServiceError(403, "FORBIDDEN", "This device cannot access the match.");
    }
  }

  function buildMiss(
    promptId: string,
    promptIndex: number,
    animationSelector: AnimationSelectorState,
    evaluatedAtIso: string,
    normalizedInput = "",
    timedOut = true,
    preferredAnimationId?: string
  ) {
    const requestedAnim =
      preferredAnimationId && preferredAnimationId in GOAL_ANIMATIONS
        ? GOAL_ANIMATIONS[preferredAnimationId as GoalAnimationId]
        : undefined;
    const { animation, nextState } =
      requestedAnim?.outcome === "miss"
        ? {
            animation: requestedAnim,
            nextState: {
              lastVariant: requestedAnim.variant,
              lastAnimationByOutcome: {
                ...animationSelector.lastAnimationByOutcome,
                miss: requestedAnim.id,
              },
            },
          }
        : selectNextGoalAnimation(animationSelector, "miss", rng);
    const result: AnswerEvaluationResult = {
      promptId,
      promptIndex,
      isCorrect: false,
      normalizedInput,
      matchedCanonicalName: null,
      outcome: "miss",
      basePoints: 0,
      skinBonusPoints: 0,
      totalPoints: 0,
      communityPickPercentage: null,
      animationId: animation.id,
      timedOut,
      evaluatedAtIso,
    };
    return { result, nextState };
  }

  async function getPostMatchRareExamples(
    mode: GameMode,
    promptIds: readonly string[]
  ): Promise<Readonly<Record<string, PostMatchRareExample>>> {
    // Anti-spoiler invariant (PO decision O5): strictly hidden in Daily Challenge.
    if (mode === "daily") {
      return {};
    }

    // Second anti-spoiler guard: strip today's Daily prompts from rare examples until 00:00 UTC.
    const todayDailyIds = getTodayDailyPromptIds();
    const eligiblePrompts: CuratedPromptRecord[] = [];
    for (const promptId of promptIds) {
      if (todayDailyIds.has(promptId)) {
        continue;
      }
      const prompt = promptById.get(promptId);
      if (!prompt || prompt.answers.length === 0) {
        continue;
      }
      eligiblePrompts.push(prompt);
    }

    if (eligiblePrompts.length === 0) {
      return {};
    }

    const countsByPrompt = await store.getPickCountsByPromptIds(
      eligiblePrompts.map((p) => p.id)
    );
    const examples: Record<string, PostMatchRareExample> = {};
    for (const prompt of eligiblePrompts) {
      const promptCounts = countsByPrompt.get(prompt.id);
      let rarest = prompt.answers[0]!;
      let rarestPicks =
        promptCounts?.get(rarest.normalizedCanonical) ?? Math.max(0, rarest.pickCount);

      for (let i = 1; i < prompt.answers.length; i += 1) {
        const candidate = prompt.answers[i]!;
        const candidatePts = GOAL_TIER_BASE_POINTS[candidate.rarityTier];
        const rarestPts = GOAL_TIER_BASE_POINTS[rarest.rarityTier];
        const candidatePicks =
          promptCounts?.get(candidate.normalizedCanonical) ??
          Math.max(0, candidate.pickCount);
        if (
          candidatePts > rarestPts ||
          (candidatePts === rarestPts && candidatePicks < rarestPicks)
        ) {
          rarest = candidate;
          rarestPicks = candidatePicks;
        }
      }

      examples[prompt.id] = {
        canonicalName: rarest.displayName ?? rarest.canonicalName,
        tier: rarest.rarityTier,
      };
    }

    return examples;
  }

  /** Everything a client needs to show the match's current prompt with the right clock. */
  function toStartPayload(match: StoredServerMatch, nowMs: number): CreateServerMatchResponse {
    const state = toPublicMatchState(match);
    return {
      matchId: match.matchId,
      mode: match.mode,
      theme: match.theme,
      ...(match.mode === "casual" && match.topic !== undefined
        ? { topic: match.topic }
        : {}),
      equippedSkinId: match.equippedSkinId,
      skinBonusActive: match.skinBonusActive,
      prompts: state.prompts,
      currentPromptIndex: match.currentPromptIndex,
      totalPrompts: match.promptIds.length,
      serverNowIso: new Date(nowMs).toISOString(),
      previewEndsAtIso: new Date(match.previewEndsAtMs).toISOString(),
      answerDeadlineIso: new Date(match.answerDeadlineMs).toISOString(),
      answerDurationMs: match.answerDurationMs,
      dailyDateUtc: match.dailyDateUtc,
      dailyNumber: state.dailyNumber ?? null,
      nextResetAtUtcIso: state.nextResetAtUtcIso ?? null,
      startedAtIso: match.startedAtIso,
      resumes: match.resumes ?? 0,
    };
  }

  /** Books the current prompt as "no answer" once its deadline has passed. */
  function recordExpiredPrompt(match: StoredServerMatch, nowMs: number): StoredServerMatch {
    const promptId = match.promptIds[match.currentPromptIndex];
    if (
      !promptId ||
      match.results.length > match.currentPromptIndex ||
      nowMs <= match.answerDeadlineMs + MATCH_CONFIG.serverLatencyToleranceMs
    ) {
      return match;
    }
    const { result, nextState } = buildMiss(
      promptId,
      match.currentPromptIndex,
      match.animationSelector,
      new Date(nowMs).toISOString(),
      "",
      true
    );
    return {
      ...match,
      animationSelector: nextState,
      results: [...match.results, result],
    };
  }

  function toNextPrompt(match: StoredServerMatch, nowMs: number): StoredServerMatch {
    const previewEndsAtMs = nowMs + MATCH_CONFIG.previewDurationMs;
    return {
      ...match,
      currentPromptIndex: match.currentPromptIndex + 1,
      promptStartedAtMs: nowMs,
      previewEndsAtMs,
      answerDeadlineMs: previewEndsAtMs + match.answerDurationMs,
    };
  }

  function toPublicMatchState(match: StoredServerMatch): MatchState {
    const visiblePromptIds = match.promptIds.slice(0, getShownPromptCount(match));
    const prompts = visiblePromptIds
      .map((id) => promptById.get(id))
      .filter((p): p is CuratedPromptRecord => p !== undefined)
      .map(toPublicTriviaPrompt);

    let phase: MatchPhase = "preview";
    if (match.completedAtIso) {
      phase = "summary";
    } else if (match.results.length > match.currentPromptIndex) {
      phase = "celebrating";
    } else if (now() >= match.previewEndsAtMs) {
      phase = "answering";
    }

    return {
      matchId: match.matchId,
      mode: match.mode,
      theme: match.theme,
      ...(match.mode === "casual" && match.topic !== undefined
        ? { topic: match.topic }
        : {}),
      phase,
      currentPromptIndex: match.currentPromptIndex,
      totalPrompts: match.promptIds.length,
      prompts,
      results: match.results,
      equippedSkinId: match.equippedSkinId,
      skinBonusActive: match.skinBonusActive,
      baseScore: match.baseScore,
      skinBonusScore: match.skinBonusScore,
      totalScore: match.totalScore,
      dailyDateUtc: match.dailyDateUtc,
      dailyNumber: match.dailyDateUtc ? getDailyNumber(match.dailyDateUtc) : null,
      nextResetAtUtcIso: match.dailyDateUtc
        ? new Date(getNextUtcMidnightMs(Date.parse(match.startedAtIso))).toISOString()
        : null,
      startedAtIso: match.startedAtIso,
      promptStartedAtIso: new Date(match.promptStartedAtMs).toISOString(),
      completedAtIso: match.completedAtIso,
    };
  }

  return {
    getEntities(category?: PromptCategory): ServerEntitiesResponse {
      const filtered = category
        ? dataset.entities.filter((e) => e.category === category)
        : dataset.entities;
      return {
        entities: filtered.map(toClientAutocompleteEntity),
        isSyntheticFallback: dataset.isSyntheticFallback,
      };
    },

    getDailyPack(dailyDateUtc: string): readonly TriviaPromptPublic[] {
      if (!isUtcDateKey(dailyDateUtc)) {
        throw new TriviaServiceError(
          400,
          "INVALID_DAILY_DATE",
          "dailyDateUtc must be a valid YYYY-MM-DD UTC date."
        );
      }
      return selectDailyPrompts(dailyDateUtc).map(toPublicTriviaPrompt);
    },

    async getDailyStatus(clientId): Promise<DailyStatus> {
      const deviceId = parseOptionalClientId(clientId);
      const clock = getDailyClockInfo(now());
      return {
        ...clock,
        attempt: deviceId
          ? await store.getDailyAttempt(deviceId, clock.serverDailyDateUtc)
          : null,
      };
    },

    async getRankedStatus(playerId: string): Promise<RankedStatus> {
      const normalizedId = parseOptionalClientId(playerId);
      if (!normalizedId || !store.ranked) {
        return { open: false, reason: "accounts_off" };
      }
      const nowMs = now();
      await lazilyCloseOverdueRankedMatch(normalizedId, nowMs);

      const week = getRankedWeek(nowMs);
      const { player, weekMatches, openMatch } =
        await store.ranked.getRankedStatusData(normalizedId, week.weekId);

      const matchesUsed = weekMatches.length;
      const matchesLeft = Math.max(0, RANKED_RULES.matchesPerWeek - matchesUsed);
      const completedScores = weekMatches
        .filter((m) => m.completedAtMs !== null)
        .map((m) => m.baseScore);
      const { weeklyScore, countedScores } = computeWeeklyScore(completedScores);

      return {
        open: true,
        weekId: week.weekId,
        weekEndsAtIso: new Date(week.endsAtMs).toISOString(),
        rating: player.rating,
        division: player.division,
        bestDivision: player.bestDivision,
        matchesUsed,
        matchesLeft,
        weeklyScore,
        countedScores,
        openMatchId: openMatch?.matchId ?? null,
        // Added by the route: closed weeks are not a matter of matches.
        news: null,
      };
    },

    async closeOverdueRankedMatches(
      options: CloseOverdueRankedMatchesOptions = {}
    ): Promise<CloseOverdueRankedMatchesResult> {
      if (!store.ranked) {
        return { closedCount: 0, failedCount: 0, damagedMatchIds: [] };
      }
      const pageSize = Math.max(1, Math.min(500, Math.floor(options.batchSize ?? 50)));
      const referenceNowMs = options.nowMs ?? now();
      const cutoffMs = referenceNowMs - RANKED_RULES.matchLifetimeMs;
      let closedCount = 0;
      let failedCount = 0;
      const damagedMatchIds: string[] = [];
      let afterId: string | null = null;
      for (;;) {
        const ids: readonly string[] = await store.ranked.listOverdueRankedMatchIds(
          cutoffMs,
          afterId,
          pageSize
        );
        // Each match in its own transaction: a damaged or locked one never holds up the others.
        for (const matchId of ids) {
          try {
            const closed = await closeRankedMatchIfOverdue(matchId, referenceNowMs, () =>
              damagedMatchIds.push(matchId)
            );
            if (closed) closedCount += 1;
          } catch (error) {
            failedCount += 1;
            console.error(`Ranked match ${matchId} could not be closed`, error);
          }
        }
        if (ids.length < pageSize) return { closedCount, failedCount, damagedMatchIds };
        afterId = ids[ids.length - 1]!;
      }
    },

    getPromptById(promptId: string): TriviaPromptPublic | null {
      const prompt = promptById.get(promptId);
      return prompt ? toPublicTriviaPrompt(prompt) : null;
    },

    async createMatch(
      input: CreateServerMatchInput
    ): Promise<CreateServerMatchResponse> {
      if (!isGameMode(input.mode)) {
        throw new TriviaServiceError(
          400,
          "INVALID_MODE",
          `Unsupported game mode "${String(input.mode)}".`
        );
      }

      const theme: ThemeId = input.theme ?? "matchday";
      if (!THEME_SET.has(theme)) {
        throw new TriviaServiceError(
          400,
          "INVALID_THEME",
          `Unsupported theme "${String(theme)}".`
        );
      }

      if (input.topic !== undefined) {
        if (!isQuestionTopic(input.topic)) {
          throw new TriviaServiceError(
            400,
            "INVALID_TOPIC",
            `Unsupported topic "${String(input.topic)}".`
          );
        }
        if (input.mode !== "casual" && input.topic !== DEFAULT_QUESTION_TOPIC) {
          throw new TriviaServiceError(
            400,
            "TOPIC_NOT_ALLOWED",
            "Question topics are only available in Casual Mode."
          );
        }
      }
      const topic: QuestionTopic | undefined =
        input.mode === "casual"
          ? input.topic ?? DEFAULT_QUESTION_TOPIC
          : undefined;

      const nowMs = now();
      const clientId = parseOptionalClientId(
        input.mode === "daily" && input.clientId?.trim() === "" ? undefined : input.clientId
      );

      if (input.mode === "ranked") {
        const activeCtx = getActivePlayerContext();
        let rankedPlayerId: string | null = null;
        if (activeCtx) {
          if (activeCtx.kind !== "account") {
            throw new TriviaServiceError(
              403,
              "RANKED_ACCOUNT_NEEDED",
              "Sign in with an account to play Ranked."
            );
          }
          rankedPlayerId = activeCtx.playerId.toLowerCase();
        } else {
          if (input.callerKind !== "account" || !clientId) {
            throw new TriviaServiceError(
              403,
              "RANKED_ACCOUNT_NEEDED",
              "Sign in with an account to play Ranked."
            );
          }
          rankedPlayerId = clientId;
        }

        if (!store.ranked) {
          throw new TriviaServiceError(
            503,
            "RANKED_UNAVAILABLE",
            "Ranked Mode is not available on this server."
          );
        }

        // Resolve equipped skin before opening the Ranked DB transaction (cosmetic only; 0 bonus).
        let equippedSkinId = input.equippedSkinId ?? null;
        if (wallet) {
          try {
            const playerWallet = await wallet.getWallet(rankedPlayerId);
            equippedSkinId =
              equippedSkinId &&
              playerWallet.ownedSkinIds.includes(equippedSkinId)
                ? equippedSkinId
                : playerWallet.equippedSkinId;
          } catch (error) {
            if (isTriviaServiceError(error) && error.code === "GUEST_MOVED") {
              throw error;
            }
            equippedSkinId = GACHA_ECONOMY.starterSkinId;
          }
        }

        const week = getRankedWeek(nowMs);
        await lazilyCloseOverdueRankedMatch(rankedPlayerId, nowMs);

        for (let attempt = 0; attempt < 2; attempt += 1) {
          const outcome = await store.ranked.runCreateRankedMatchTx<
            | { readonly kind: "created"; readonly stored: StoredServerMatch }
            | { readonly kind: "close_overdue"; readonly matchId: string }
          >(rankedPlayerId, week.weekId, async (tx) => {
            const open = await tx.getOpenRankedMatch();
            if (open) {
              if (isRankedOverdueMs(open.startedAtMs, nowMs)) {
                return { kind: "close_overdue", matchId: open.matchId };
              }
              throw new TriviaServiceError(
                409,
                "RANKED_IN_PROGRESS",
                "You already have an open Ranked match.",
                { matchId: open.matchId }
              );
            }

            const weekCount = await tx.countWeekMatches();
            if (weekCount >= RANKED_RULES.matchesPerWeek) {
              throw new TriviaServiceError(
                409,
                "RANKED_LIMIT_REACHED",
                `You've played all ${RANKED_RULES.matchesPerWeek} Ranked matches this week.`
              );
            }

            const history = await tx.getPromptHistory();
            const selectedPrompts = selectRankedPrompts(history, nowMs);
            if (selectedPrompts.length === 0) {
              throw new TriviaServiceError(
                409,
                "NO_PROMPTS_AVAILABLE",
                "No trivia prompts are available to start a match."
              );
            }

            const answerDurationMs = MATCH_CONFIG.answerDurationMs;
            const previewEndsAtMs = nowMs + MATCH_CONFIG.previewDurationMs;
            const answerDeadlineMs = previewEndsAtMs + answerDurationMs;
            const startedAtIso = new Date(nowMs).toISOString();
            const matchId = `fk-ranked-${randomUUID()}`;

            const stored: StoredServerMatch = {
              matchId,
              clientId: rankedPlayerId,
              mode: "ranked",
              theme,
              equippedSkinId,
              skinBonusActive: false,
              promptIds: selectedPrompts.map((p) => p.id),
              currentPromptIndex: 0,
              promptStartedAtMs: nowMs,
              previewEndsAtMs,
              answerDeadlineMs,
              answerDurationMs,
              hintUsed: false,
              rarityUpgradeUsed: false,
              playerSubmittedAnswer: false,
              animationSelector: createAnimationSelectorState(),
              results: [],
              baseScore: 0,
              skinBonusScore: 0,
              totalScore: 0,
              dailyDateUtc: null,
              startedAtIso,
              completedAtIso: null,
              summary: null,
              rankedWeek: week.weekId,
            };

            await tx.insertMatch(stored);
            return { kind: "created", stored };
          });

          if (outcome.kind === "created") {
            return toStartPayload(outcome.stored, nowMs);
          }
          await lazilyCloseOverdueRankedMatch(rankedPlayerId, nowMs);
        }

        throw new TriviaServiceError(
          503,
          "MATCH_BUSY",
          "Could not start Ranked match. Please try again."
        );
      }

      const dailyClock = input.mode === "daily" ? getDailyClockInfo(nowMs) : null;
      const dailyDateUtc = dailyClock?.serverDailyDateUtc ?? null;
      if (dailyClock) {
        if (!clientId) {
          throw new TriviaServiceError(
            400, "CLIENT_ID_REQUIRED", "A clientId is required to start a Daily Challenge."
          );
        }
        const requestedDate = input.clientDailyDateUtc ?? input.dailyDateUtc;
        if (requestedDate != null && !isUtcDateKey(requestedDate)) {
          throw new TriviaServiceError(
            400,
            "INVALID_DAILY_DATE",
            "dailyDateUtc must be a valid YYYY-MM-DD UTC date."
          );
        }
        if (requestedDate != null && requestedDate !== dailyClock.serverDailyDateUtc) {
          throw new TriviaServiceError(
            409,
            "DAILY_DATE_ROLLED",
            "A new Daily just started. Refreshing…",
            { serverDailyDateUtc: dailyClock.serverDailyDateUtc }
          );
        }
        // Guest device IDs prevent accidental replays. Accounts will enforce the lock by user ID.
        const existing = await store.getDailyAttempt(clientId, dailyClock.serverDailyDateUtc);
        if (existing) {
          throwDailyConflict(existing);
        }
      }

      const selectedPrompts =
        input.mode === "daily" && dailyDateUtc
          ? selectDailyPrompts(dailyDateUtc)
          : await selectPoolPrompts(
              input.mode as Exclude<GameMode, "daily">,
              theme,
              input.packId,
              clientId,
              input.recentPromptIds,
              topic ?? DEFAULT_QUESTION_TOPIC
            );

      if (selectedPrompts.length === 0) {
        throw new TriviaServiceError(
          409,
          "NO_PROMPTS_AVAILABLE",
          "No trivia prompts are available to start a match."
        );
      }

      let equippedSkinId = input.equippedSkinId ?? null;
      if (wallet) {
        if (!clientId) {
          equippedSkinId = GACHA_ECONOMY.starterSkinId;
        } else {
          try {
            const deviceWallet = await wallet.getWallet(clientId);
            equippedSkinId =
              equippedSkinId &&
              deviceWallet.ownedSkinIds.includes(equippedSkinId)
                ? equippedSkinId
                : deviceWallet.equippedSkinId;
          } catch (error) {
            if (isTriviaServiceError(error) && error.code === "GUEST_MOVED") {
              throw error;
            }
            equippedSkinId = GACHA_ECONOMY.starterSkinId;
          }
        }
      }
      const equippedSkin = resolveSkin(equippedSkinId);
      const skinBonusActive = isSkinBonusActive(input.mode);
      const answerDurationMs = getEffectiveAnswerDurationMs(
        input.mode,
        equippedSkin
      );

      const previewEndsAtMs = nowMs + MATCH_CONFIG.previewDurationMs;
      const answerDeadlineMs = previewEndsAtMs + answerDurationMs;
      const startedAtIso = new Date(nowMs).toISOString();
      const matchId = `fk-${input.mode}-${randomUUID()}`;

      const stored: StoredServerMatch = {
        matchId,
        clientId,
        mode: input.mode,
        theme,
        ...(topic !== undefined ? { topic } : {}),
        equippedSkinId,
        skinBonusActive,
        promptIds: selectedPrompts.map((p) => p.id),
        currentPromptIndex: 0,
        promptStartedAtMs: nowMs,
        previewEndsAtMs,
        answerDeadlineMs,
        answerDurationMs,
        hintUsed: false,
        rarityUpgradeUsed: false,
        playerSubmittedAnswer: false,
        animationSelector: createAnimationSelectorState(),
        results: [],
        baseScore: 0,
        skinBonusScore: 0,
        totalScore: 0,
        dailyDateUtc,
        startedAtIso,
        completedAtIso: null,
        summary: null,
      };

      const createOutcome = await store.createMatch(stored);
      if (!createOutcome.created) {
        throwDailyConflict(createOutcome.existingDaily);
      }

      return toStartPayload(stored, nowMs);
    },

    async getMatchPublicState(matchId, clientId): Promise<MatchState | null> {
      let match = await store.getMatch(matchId);
      if (!match) return null;
      assertMatchAccess(match, clientId);
      const nowMs = now();
      if (isRankedMatchOverdue(match, nowMs)) {
        // Read again in any case: another request may have closed it first.
        await closeRankedMatchIfOverdue(matchId, nowMs);
        match = (await store.getMatch(matchId)) ?? match;
      }
      return toPublicMatchState(match);
    },

    async listRecentMatches(limit = 5, clientId): Promise<readonly MatchSummary[]> {
      const deviceId = clientId?.trim() ? parseOptionalClientId(clientId) : null;
      return deviceId ? await store.listCompletedSummaries(deviceId, limit) : [];
    },

    async advancePrompt(
      matchId,
      clientId,
      options = {}
    ): Promise<AdvancePromptResponse> {
      const outcome = await store.withMatch<
        | { readonly kind: "ok"; readonly response: AdvancePromptResponse }
        | { readonly kind: "no_more_prompts" }
        | {
            readonly kind: "closed_overdue";
            readonly coinItem: ClosedRankedCoinItem | null;
          }
      >(matchId, async (tx) => {
        let match = await requireMatch(tx, matchId);
        assertMatchAccess(match, clientId);

        if (match.completedAtIso) {
          throw new TriviaServiceError(
            409,
            "MATCH_COMPLETED",
            "Cannot advance a match that is already completed."
          );
        }

        const nowMs = now();
        if (isRankedMatchOverdue(match, nowMs)) {
          const finished = await finishMatchInTx(tx, match, nowMs, true);
          return { kind: "closed_overdue", coinItem: finished.coinItem };
        }

        const toTimingResponse = (m: StoredServerMatch): AdvancePromptResponse => {
          const activePromptId = m.promptIds[m.currentPromptIndex];
          const activePromptRecord = activePromptId
            ? promptById.get(activePromptId)
            : undefined;
          if (!activePromptRecord) {
            throw new TriviaServiceError(
              404,
              "PROMPT_NOT_FOUND",
              "Active prompt could not be loaded."
            );
          }
          return {
            matchId: m.matchId,
            currentPromptIndex: m.currentPromptIndex,
            prompt: toPublicTriviaPrompt(activePromptRecord),
            serverNowIso: new Date(nowMs).toISOString(),
            previewEndsAtIso: new Date(m.previewEndsAtMs).toISOString(),
            answerDeadlineIso: new Date(m.answerDeadlineMs).toISOString(),
            answerDurationMs: m.answerDurationMs,
          };
        };

        // Idempotent advance retry: client sends the prompt index it is advancing from.
        if (options.fromPromptIndex !== undefined) {
          if (options.fromPromptIndex === match.currentPromptIndex - 1) {
            return { kind: "ok", response: toTimingResponse(match) };
          }
          if (options.fromPromptIndex !== match.currentPromptIndex) {
            throw new TriviaServiceError(
              400,
              "PROMPT_MISMATCH",
              "fromPromptIndex does not match the active prompt."
            );
          }
        }

        if (match.results.length <= match.currentPromptIndex) {
          // Legacy/no-body idempotent retry while still in the newly-advanced prompt's preview window.
          if (
            options.fromPromptIndex === undefined &&
            match.currentPromptIndex > 0 &&
            nowMs < match.previewEndsAtMs
          ) {
            return { kind: "ok", response: toTimingResponse(match) };
          }

          // Auto-record an expired timeout miss if the server deadline + tolerance has elapsed.
          match = recordExpiredPrompt(match, nowMs);
          if (match.results.length <= match.currentPromptIndex) {
            throw new TriviaServiceError(
              409,
              "PROMPT_NOT_ANSWERED",
              "Current prompt must be evaluated before advancing."
            );
          }
        }

        const nextIndex = match.currentPromptIndex + 1;
        if (nextIndex >= match.promptIds.length) {
          // Persist any auto-recorded final prompt timeout and return so the transaction commits
          // before throwing NO_MORE_PROMPTS outside the transaction.
          await tx.saveMatch(match);
          return { kind: "no_more_prompts" };
        }

        const updated = toNextPrompt(match, nowMs);
        await tx.saveMatch(updated);

        return { kind: "ok", response: toTimingResponse(updated) };
      });

      if (outcome.kind === "closed_overdue") {
        await settleCoinPayment(outcome.coinItem);
        throw new TriviaServiceError(
          409,
          "MATCH_COMPLETED",
          "This Ranked match has expired and been closed."
        );
      }

      if (outcome.kind === "no_more_prompts") {
        throw new TriviaServiceError(
          409,
          "NO_MORE_PROMPTS",
          "All prompts have been played; complete the match instead."
        );
      }

      return outcome.response;
    },

    async resumeMatch(matchId, clientId): Promise<ResumeServerMatchResponse> {
      const outcome = await store.withMatch<
        | { readonly kind: "ok"; readonly response: ResumeServerMatchResponse }
        | {
            readonly kind: "closed_overdue";
            readonly coinItem: ClosedRankedCoinItem | null;
          }
      >(matchId, async (tx) => {
        const stored = await requireMatch(tx, matchId);
        assertMatchAccess(stored, clientId);

        if (stored.completedAtIso) {
          throw new TriviaServiceError(
            409,
            "MATCH_COMPLETED",
            "Cannot resume a match that is already completed."
          );
        }
        if (stored.mode !== "daily" && stored.mode !== "ranked") {
          throw new TriviaServiceError(
            409,
            "RESUME_NOT_SUPPORTED",
            "Only Daily and Ranked matches can be resumed."
          );
        }

        // The clock kept running while the player was away.
        const nowMs = now();
        if (isRankedMatchOverdue(stored, nowMs)) {
          const finished = await finishMatchInTx(tx, stored, nowMs, true);
          return { kind: "closed_overdue", coinItem: finished.coinItem };
        }

        let match = recordExpiredPrompt(stored, nowMs);
        if (
          match.results.length > match.currentPromptIndex &&
          match.currentPromptIndex + 1 < match.promptIds.length
        ) {
          match = toNextPrompt(match, nowMs);
        }
        match = { ...match, resumes: (stored.resumes ?? 0) + 1 };
        await tx.saveMatch(match);

        return {
          kind: "ok",
          response: { ...toStartPayload(match, nowMs), results: match.results },
        };
      });

      if (outcome.kind === "closed_overdue") {
        await settleCoinPayment(outcome.coinItem);
        throw new TriviaServiceError(
          409,
          "MATCH_COMPLETED",
          "This Ranked match has expired and been closed."
        );
      }

      return outcome.response;
    },

    async evaluateAnswer(
      matchId: string,
      input: EvaluateServerAnswerInput,
      clientId?: string
    ): Promise<AnswerEvaluationResult> {
      const outcome = await store.withMatch<
        | { readonly kind: "ok"; readonly result: AnswerEvaluationResult }
        | {
            readonly kind: "closed_overdue";
            readonly coinItem: ClosedRankedCoinItem | null;
          }
      >(matchId, async (tx) => {
        const match = await requireMatch(tx, matchId);
        assertMatchAccess(match, clientId);

        if (match.completedAtIso) {
          throw new TriviaServiceError(
            409,
            "MATCH_COMPLETED",
            "Cannot evaluate an answer for a completed match."
          );
        }

        const nowMs = now();
        if (isRankedMatchOverdue(match, nowMs)) {
          const finished = await finishMatchInTx(tx, match, nowMs, true);
          return { kind: "closed_overdue", coinItem: finished.coinItem };
        }

        const normalizedInput = normalizeFootballText(input.rawInput);
        const clientTimedOut = Boolean(input.timedOut);

        // Idempotent retry: return the stored result when retrying the same evaluated prompt submission/timeout.
        const existingResult = match.results.find((r) => r.promptId === input.promptId);
        if (existingResult) {
          if (
            existingResult.normalizedInput === normalizedInput ||
            (existingResult.timedOut && clientTimedOut)
          ) {
            return { kind: "ok", result: existingResult };
          }
          throw new TriviaServiceError(
            409,
            "PROMPT_ALREADY_ANSWERED",
            "The current prompt has already been evaluated."
          );
        }

        if (match.results.length > match.currentPromptIndex) {
          throw new TriviaServiceError(
            409,
            "PROMPT_ALREADY_ANSWERED",
            "The current prompt has already been evaluated."
          );
        }

        const expectedPromptId = match.promptIds[match.currentPromptIndex];
        if (!expectedPromptId || input.promptId !== expectedPromptId) {
          throw new TriviaServiceError(
            400,
            "PROMPT_MISMATCH",
            "Submitted promptId does not match the active prompt."
          );
        }

        const prompt = promptById.get(expectedPromptId);
        if (!prompt) {
          throw new TriviaServiceError(
            404,
            "PROMPT_NOT_FOUND",
            `Prompt "${expectedPromptId}" was not found.`
          );
        }

        if (nowMs < match.previewEndsAtMs - PREVIEW_CLOCK_TOLERANCE_MS) {
          throw new TriviaServiceError(409, "PREVIEW_ACTIVE", "Prompt preview is still active.");
        }
        const evaluatedAtIso = new Date(nowMs).toISOString();

        // Authoritative server deadline check (PRD §8: +1500ms latency tolerance).
        const serverExpired =
          nowMs > match.answerDeadlineMs + MATCH_CONFIG.serverLatencyToleranceMs;
        const playerSubmitted = !clientTimedOut && normalizedInput.length > 0;
        const nextPlayerSubmittedAnswer =
          Boolean(match.playerSubmittedAnswer) || playerSubmitted;

        if (serverExpired || clientTimedOut || normalizedInput.length === 0) {
          const { result, nextState } = buildMiss(
            prompt.id,
            match.currentPromptIndex,
            match.animationSelector,
            evaluatedAtIso,
            normalizedInput,
            true,
            clientTimedOut || serverExpired ? input.animationId : undefined
          );

          await tx.saveMatch({
            ...match,
            playerSubmittedAnswer: nextPlayerSubmittedAnswer,
            animationSelector: nextState,
            results: [...match.results, result],
          });

          return { kind: "ok", result };
        }

        const matched =
          findAnswer(prompt.answers, normalizedInput) ??
          findByShortName(prompt, normalizedInput);

        if (!matched) {
          const { result, nextState } = buildMiss(
            prompt.id,
            match.currentPromptIndex,
            match.animationSelector,
            evaluatedAtIso,
            normalizedInput,
            false
          );

          await tx.saveMatch({
            ...match,
            playerSubmittedAnswer: true,
            animationSelector: nextState,
            results: [...match.results, result],
          });

          return { kind: "ok", result };
        }

        // Increment server-side community pick count and batch-read counts for this prompt.
        const updatedPickCount = await tx.incrementPickCount(
          prompt.id,
          matched.normalizedCanonical,
          matched.pickCount
        );
        const countsByPrompt = await tx.getPickCountsByPromptIds([prompt.id]);
        const promptCounts = countsByPrompt.get(prompt.id);
        const totalPicks = prompt.answers.reduce(
          (sum, ans) =>
            sum +
            (ans.normalizedCanonical === matched.normalizedCanonical
              ? updatedPickCount
              : (promptCounts?.get(ans.normalizedCanonical) ??
                Math.max(0, ans.pickCount))),
          0
        );
        const communityPickPercentage = computeCommunityPickPercentage(
          updatedPickCount,
          totalPicks
        );

        const equippedSkin = resolveSkin(match.equippedSkinId);

        // Strict Casual-only UR rarity upgrade (auto on first non-half_field goal; disabled in Daily & Ranked).
        const upgrade = applyRarityUpgradeIfAvailable(
          match.mode,
          matched.rarityTier,
          equippedSkin,
          match.rarityUpgradeUsed
        );
        const effectiveOutcome = upgrade.outcome;

        // Strict Casual-only score bonus (0 in Daily & Ranked).
        const score = calculateScoreBreakdown(
          match.mode,
          GOAL_OUTCOME_BASE_POINTS[matched.rarityTier],
          equippedSkin,
          GOAL_OUTCOME_BASE_POINTS[effectiveOutcome]
        );

        const { animation, nextState: nextAnimationSelector } =
          selectNextGoalAnimation(match.animationSelector, effectiveOutcome, rng);

        const result: AnswerEvaluationResult = {
          promptId: prompt.id,
          promptIndex: match.currentPromptIndex,
          isCorrect: true,
          normalizedInput,
          matchedCanonicalName: matched.displayName ?? matched.canonicalName,
          outcome: effectiveOutcome,
          basePoints: score.basePoints,
          skinBonusPoints: score.skinBonusPoints,
          totalPoints: score.totalPoints,
          communityPickPercentage,
          animationId: animation.id,
          upgradedFromTier:
            isSkinBonusActive(match.mode) && upgrade.upgraded
              ? upgrade.upgradedFromTier
              : undefined,
          timedOut: false,
          evaluatedAtIso,
        };

        const nextBaseScore = match.baseScore + score.basePoints;
        const nextSkinBonusScore = match.skinBonusScore + score.skinBonusPoints;

        await tx.saveMatch({
          ...match,
          rarityUpgradeUsed: match.rarityUpgradeUsed || upgrade.consumedUpgrade,
          playerSubmittedAnswer: true,
          animationSelector: nextAnimationSelector,
          results: [...match.results, result],
          baseScore: nextBaseScore,
          skinBonusScore: nextSkinBonusScore,
          totalScore: nextBaseScore + nextSkinBonusScore,
        });

        return { kind: "ok", result };
      });

      if (outcome.kind === "closed_overdue") {
        await settleCoinPayment(outcome.coinItem);
        throw new TriviaServiceError(
          409,
          "MATCH_COMPLETED",
          "This Ranked match has expired and been closed."
        );
      }

      return outcome.result;
    },

    async requestHint(matchId, promptId, clientId): Promise<MatchHintPayload | null> {
      return await store.withMatch(matchId, async (tx) => {
        const match = await requireMatch(tx, matchId);
        assertMatchAccess(match, clientId);

        if (match.completedAtIso) {
          throw new TriviaServiceError(
            409,
            "MATCH_COMPLETED",
            "Cannot request a hint for a completed match."
          );
        }

        const activePromptId = match.promptIds[match.currentPromptIndex];
        if (!activePromptId || promptId !== activePromptId) {
          throw new TriviaServiceError(
            400,
            "PROMPT_MISMATCH",
            "Hint requested for a prompt that is not currently active."
          );
        }

        // Integrity invariant: hints are strictly Casual-only (0 gameplay bonus in Daily & Ranked).
        if (!isSkinBonusActive(match.mode)) {
          return null;
        }

        // Hints are only allowed on an unresolved prompt during the authoritative answering window.
        if (match.results.length > match.currentPromptIndex) {
          throw new TriviaServiceError(
            409,
            "PROMPT_ALREADY_ANSWERED",
            "Cannot request a hint after the prompt has been answered."
          );
        }

        const nowMs = now();
        if (nowMs < match.previewEndsAtMs - PREVIEW_CLOCK_TOLERANCE_MS) {
          throw new TriviaServiceError(
            409,
            "PREVIEW_ACTIVE",
            "Prompt preview is still active."
          );
        }
        if (nowMs > match.answerDeadlineMs + MATCH_CONFIG.serverLatencyToleranceMs) {
          throw new TriviaServiceError(
            409,
            "ANSWER_WINDOW_EXPIRED",
            "The answering window for this prompt has expired."
          );
        }

        // The answer to the first request may have been lost: the same question gets the same hint.
        if (match.spentHint?.promptId === promptId) {
          return { text: match.spentHint.text };
        }
        const equippedSkin = resolveSkin(match.equippedSkinId);
        if (!hasAvailableMatchHint(match.mode, equippedSkin, match.hintUsed)) {
          return null;
        }

        // Second anti-spoiler guard: never give a hint for a prompt in today's Daily pack.
        if (getTodayDailyPromptIds(nowMs).has(promptId)) {
          return null;
        }

        const prompt = promptById.get(promptId);
        if (!prompt || !prompt.hintMetadataAvailable || prompt.answers.length === 0) {
          return null;
        }

        const countsByPrompt = await tx.getPickCountsByPromptIds([prompt.id]);
        const promptCounts = countsByPrompt.get(prompt.id);
        const text = buildMatchHint({
          ...prompt,
          answers: prompt.answers.map((answer) => ({
            ...answer,
            pickCount:
              promptCounts?.get(answer.normalizedCanonical) ??
              Math.max(0, answer.pickCount),
          })),
        });
        if (!text) {
          return null;
        }

        await tx.saveMatch({
          ...match,
          hintUsed: true,
          spentHint: { promptId, text },
        });

        return { text };
      });
    },

    getPostMatchRareExamples,

    async completeMatch(
      matchId,
      options = {},
      clientId
    ): Promise<CompleteServerMatchResponse> {
      // Commit the match (with coinsPending when owed) before calling the wallet so we
      // never hold two pool connections at once.
      const completed = await store.withMatch(matchId, async (tx) => {
        const match = await requireMatch(tx, matchId);
        assertMatchAccess(match, clientId);
        const nowMs = now();
        if (
          options.forfeit &&
          options.resumes !== undefined &&
          !match.summary &&
          options.resumes !== (match.resumes ?? 0)
        ) {
          throw new TriviaServiceError(
            409,
            "MATCH_RESUMED",
            "This match went on in another tab or on another device."
          );
        }
        const forceForfeit =
          options.forfeit === true || isRankedMatchOverdue(match, nowMs);
        return await finishMatchInTx(tx, match, nowMs, forceForfeit);
      });

      const examplePromptIds = completed.promptIds.slice(
        0,
        completed.shownPromptCount
      );
      const rareExamples = await getPostMatchRareExamples(
        completed.mode,
        examplePromptIds
      );

      await settleCoinPayment(completed.coinItem);

      return {
        summary: completed.summary,
        rareExamples,
      };
    },

    async settlePlayedMatches(clientId): Promise<void> {
      const matchIds = await store.listPlayedUnfinishedMatchIds(clientId);
      for (const matchId of matchIds) {
        await this.completeMatch(matchId, {}, clientId);
      }
    },

    async reportMissingAnswer(
      input: MissingAnswerReportInput,
      clientId?: string
    ): Promise<{
      readonly ok: true;
      readonly id: string;
    }> {
      const matchId = input.matchId.trim();
      const promptId = input.promptId.trim();
      const submittedAnswer = input.answer.trim();
      const note = input.note.trim();

      if (matchId.length === 0 || matchId.length > 128) {
        throw new TriviaServiceError(
          400,
          "INVALID_MATCH_ID",
          "A valid matchId is required."
        );
      }
      if (promptId.length === 0 || promptId.length > 128) {
        throw new TriviaServiceError(
          400,
          "INVALID_PROMPT_ID",
          "A valid promptId is required."
        );
      }
      if (submittedAnswer.length === 0 || submittedAnswer.length > MATCH_CONFIG.maxAnswerLength) {
        throw new TriviaServiceError(
          400,
          "INVALID_ANSWER",
          `An answer between 1 and ${MATCH_CONFIG.maxAnswerLength} characters is required.`
        );
      }
      if (note.length > MATCH_CONFIG.maxReportNoteLength) {
        throw new TriviaServiceError(
          400,
          "INVALID_NOTE",
          `Note must be ${MATCH_CONFIG.maxReportNoteLength} characters or fewer.`
        );
      }

      const match = await requireMatch(store, matchId);
      assertMatchAccess(match, clientId);
      const shownPromptIds = match.promptIds.slice(0, getShownPromptCount(match));
      if (!shownPromptIds.includes(promptId)) {
        throw new TriviaServiceError(400, "PROMPT_MISMATCH", "The prompt does not belong to this match.");
      }

      const id = `rpt-${randomUUID()}`;
      await store.saveMissingAnswerReport({
        id,
        matchId,
        promptId,
        submittedAnswer,
        note,
        createdAtIso: new Date(now()).toISOString(),
      });

      return { ok: true, id };
    },
  };
}

type VersionedTriviaStore = ServerTriviaStore & {
  readonly __storeVersion?: number;
  readonly __dbUrl?: string;
};

interface GlobalTriviaServiceContainer {
  __shoozServerTriviaService?: ServerTriviaService & {
    readonly __serviceVersion: number;
    readonly __isDefaultSingleton?: boolean;
    readonly __dbUrl?: string;
  };
  __shoozServerTriviaStore?: VersionedTriviaStore;
}

const globalForService = globalThis as unknown as GlobalTriviaServiceContainer;

export function getSharedServerTriviaStore(): ServerTriviaStore {
  const dbUrl = process.env.DATABASE_URL?.trim() ?? "";
  const existing = globalForService.__shoozServerTriviaStore;
  // A store left on globalThis by older code before HMR or for a different DATABASE_URL must not be reused.
  if (
    existing?.__storeVersion === TRIVIA_STORE_VERSION &&
    existing.__dbUrl === dbUrl &&
    typeof existing.withMatch === "function" &&
    typeof existing.getPickCountsByPromptIds === "function" &&
    typeof existing.listPlayedUnfinishedMatchIds === "function"
  ) {
    return existing;
  }
  const baseStore = dbUrl
    ? createPgTriviaStore({ db: getDb(dbUrl)! })
    : createLocalServerStore();
  const tagged: VersionedTriviaStore = Object.assign(baseStore, {
    __storeVersion: TRIVIA_STORE_VERSION,
    __dbUrl: dbUrl,
  });
  globalForService.__shoozServerTriviaStore = tagged;
  return tagged;
}

export function getSharedLocalTriviaStore(): ServerTriviaStore {
  return getSharedServerTriviaStore();
}

export function getServerTriviaService(): ServerTriviaService {
  const dbUrl = process.env.DATABASE_URL?.trim() ?? "";
  const existing = globalForService.__shoozServerTriviaService;
  if (
    existing?.__serviceVersion === SERVICE_VERSION &&
    typeof existing.getDailyStatus === "function" &&
    (existing.__isDefaultSingleton === false || existing.__dbUrl === dbUrl)
  ) {
    return existing;
  }
  const store = getSharedServerTriviaStore();
  // The module-level JSON cache can outlive the previous HMR singleton.
  const dataset = loadCuratedDataset({ bypassCache: true });
  const service = Object.assign(
    createServerTriviaService({
      store,
      dataset,
      wallet: getServerWalletService(),
    }),
    {
      __serviceVersion: SERVICE_VERSION,
      __isDefaultSingleton: true,
      __dbUrl: dbUrl,
    }
  );
  globalForService.__shoozServerTriviaService = service;
  return service;
}

export function setServerTriviaServiceForTesting(
  service: ServerTriviaService | undefined
): void {
  if (!service) {
    globalForService.__shoozServerTriviaService = undefined;
    globalForService.__shoozServerTriviaStore = undefined;
    return;
  }
  globalForService.__shoozServerTriviaService = Object.assign(service, {
    __serviceVersion: SERVICE_VERSION,
    __isDefaultSingleton: false,
  });
}

export interface StandaloneCloseOverdueOptions
  extends CloseOverdueRankedMatchesOptions {
  readonly service?: ServerTriviaService;
}

/**
 * Closes all overdue Ranked matches (2 h after start) in batches using FOR UPDATE SKIP LOCKED.
 * Intended for the PB13 scheduled closing job and maintenance scripts.
 */
export async function closeOverdueRankedMatches(
  options: StandaloneCloseOverdueOptions = {}
): Promise<CloseOverdueRankedMatchesResult> {
  const service = options.service ?? getServerTriviaService();
  return await service.closeOverdueRankedMatches({
    batchSize: options.batchSize,
    nowMs: options.nowMs,
  });
}
