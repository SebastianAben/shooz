"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { getUtcDateKey } from "@/contracts/daily";
import {
  DEFAULT_QUESTION_TOPIC,
  MATCH_CONFIG,
  type GameMode,
  type GoalAnimationId,
  type GoalOutcome,
  type GoalTier,
  type QuestionTopic,
  type ThemeId,
} from "@/contracts/game";
import { RANKED_RULES } from "@/contracts/ranked";
import type {
  CompleteMatchOptions,
  MatchRepository,
  PostMatchRareExample,
  TriviaRepository,
} from "@/contracts/repositories";
import { isSkinBonusActive, type SkinDefinition } from "@/contracts/skins";
import type { StageCommand, StageCueId } from "@/contracts/stage";
import type {
  AnswerEvaluationResult,
  MatchState,
  MatchSummary,
  PromptCategory,
  TriviaPromptPublic,
} from "@/contracts/trivia";
import {
  SYNTHETIC_ENTITY_CATALOG,
  createInitialMatchState,
  getEffectiveAnswerDurationMs,
  hasAvailableMatchHint,
  matchReducer,
  rankAutocompleteSuggestions,
  normalizeFootballText,
  selectNextGoalAnimation,
  type AutocompleteEntity,
  type AutocompleteSuggestion,
  type MatchEngineState,
} from "@/engine/match";
import { getBackViewTimeline } from "@/engine/stage/backViewTimeline";
import { isBearRig } from "@/engine/stage/skinAppearance";
import { SKIN_ROSTER } from "@/repositories/local/skinRoster";
import type {
  StageAnimationEvent,
  StageContactEvent,
  StagePlayback,
} from "@/engine/stage/stadiumStageController";
import {
  ApiRequestError,
  DailyDateRolledError,
  type ServerMatchTiming,
} from "@/repositories/api/apiClient";
import {
  createLocalMatchRepository,
  createLocalTriviaRepository,
} from "@/repositories/local";
import { resolveBannerTitle } from "./bannerFit";
import {
  buildForfeitedDailySummary,
  formatMatchShareTextWithDailyNumber,
} from "./dailyHelpers";
import {
  createInitialMatchUiState,
  isMatchUiInActiveMatch,
  matchUiReducer,
  type MatchUiState,
} from "./matchUiReducer";
import { MATCH_UI_TIMING } from "./timing";
import { getFocusedTopicLabel } from "./topicLabel";

export type LegacyMatchSoundEvent =
  | "lock_in"
  | "kickoff_whistle"
  | "tick"
  | "time_up"
  | "goal_tap_in"
  | "goal_inside_box"
  | "goal_outside_box"
  | "goal_screamer"
  | "goal_half_field"
  | "miss"
  | "full_time_whistle";

export type MatchSoundEvent =
  | LegacyMatchSoundEvent
  | { readonly type: "prompt_preview" }
  | { readonly type: "answer_selected" }
  | { readonly type: "lock_in" }
  | { readonly type: "kickoff_whistle" }
  | { readonly type: "time_up" }
  | { readonly type: "full_time_whistle" }
  | { readonly type: "tick"; readonly secondsLeft: 1 | 2 | 3 | 4 | 5 }
  | { readonly type: "kick_contact"; readonly outcome: GoalOutcome }
  | { readonly type: "ball_touch" }
  | { readonly type: "stage_cue"; readonly cueId: StageCueId; readonly tier?: GoalTier }
  | { readonly type: "goal"; readonly tier: GoalTier }
  | { readonly type: "miss"; readonly animationId: GoalAnimationId | null };

export type ShotEntry =
  | { readonly status: "upcoming" }
  | { readonly status: "current" }
  | {
      readonly status: "goal";
      readonly tier: Exclude<GoalOutcome, "miss">;
      readonly points: number;
    }
  | { readonly status: "miss" };

export type AnswerSubstate =
  | "locked"
  | "ready"
  | "submitting"
  | "correct"
  | "wrong"
  | "timeout";

export const PROMPT_CATEGORY_LABELS: Readonly<Record<PromptCategory, string>> = {
  player: "PLAYER",
  club: "CLUB",
  manager: "MANAGER",
  country: "COUNTRY",
  tournament: "TOURNAMENT",
  transfer: "TRANSFER",
  record: "RECORD",
  trophy: "TROPHY",
  stadium: "STADIUM",
  christmas_special: "FESTIVE",
};

const PROMPT_CATEGORY_SPOKEN: Readonly<Record<PromptCategory, string>> = {
  player: "Player",
  club: "Club",
  manager: "Manager",
  country: "Country",
  tournament: "Tournament",
  transfer: "Transfer",
  record: "Record",
  trophy: "Trophy",
  stadium: "Stadium",
  christmas_special: "Festive",
};

const DIRECT_ENTITY_CATEGORIES = new Set<PromptCategory>([
  "player",
  "club",
  "manager",
  "country",
  "stadium",
]);

function getPerfNow(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function isCoarsePointer(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(pointer: coarse)").matches;
}

function formatPickRateSentence(pickPct: number | null): string {
  if (pickPct === null || !Number.isFinite(pickPct)) {
    return "";
  }
  if (pickPct > 0 && pickPct < 0.1) {
    return " Picked by under 0.1% of players.";
  }
  return ` Picked by ${pickPct.toFixed(1)}% of players.`;
}

function buildResultAnnouncement(
  result: AnswerEvaluationResult,
  skinBonusActive: boolean
): string {
  const title = resolveBannerTitle(result.outcome, result.animationId);
  if (result.outcome === "miss") {
    return `${title} No goal.`;
  }
  const bonusPart =
    skinBonusActive && result.skinBonusPoints > 0
      ? `, plus ${result.skinBonusPoints} skin bonus`
      : "";
  const pickPart = formatPickRateSentence(result.communityPickPercentage);
  return `${title} ${result.basePoints} points${bonusPart}.${pickPart}`;
}

/** The server no longer has this match, or it was finished elsewhere (another tab). Retrying cannot help. */
function isMatchGone(error: unknown): boolean {
  return (
    error instanceof ApiRequestError &&
    (error.code === "MATCH_COMPLETED" || error.code === "MATCH_NOT_FOUND")
  );
}

/** The server read the request and refused it. The same request would be refused again. */
function isRefused(error: unknown): boolean {
  return (
    error instanceof ApiRequestError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408 &&
    error.status !== 429 &&
    error.code !== "PREVIEW_ACTIVE"
  );
}

/** The same Daily moved on somewhere else, such as a second tab. */
function isOutOfStep(error: unknown): boolean {
  return (
    error instanceof ApiRequestError &&
    (error.code === "PROMPT_ALREADY_ANSWERED" || error.code === "PROMPT_MISMATCH")
  );
}

/** Waits before each new try to finish a Ranked match, three minutes together. */
const FINISH_RETRY_DELAYS_MS = [2_000, 4_000, 8_000, 15_000, 30_000, 60_000, 60_000];

function getPlayedInputs(match: MatchState): string[] {
  return Array.from({ length: match.totalPrompts }, (_, index) => {
    const played = match.results[index];
    return played?.matchedCanonicalName ?? played?.normalizedInput ?? "";
  });
}

interface ServerTimedMatchRepository extends MatchRepository {
  advancePrompt?: (
    matchId: string,
    fromPromptIndex?: number
  ) => Promise<
    ServerMatchTiming & {
      readonly matchId: string;
      readonly prompt?: TriviaPromptPublic;
    }
  >;
  getMatchTiming?: (matchId: string) => ServerMatchTiming | null;
}

/**
 * Puts the server's deadlines on this browser's `performance.now()`, so a wrong wall clock never
 * skips the preview (409 PREVIEW_ACTIVE) or leaves the input open past the server's cutoff.
 * `serverOffsetMs` also takes off the time a slow answer was on its way. Without it the server's
 * own "now" of the answer is used, and without that the full durations.
 */
function resolvePerfDeadlines(
  timing: ServerMatchTiming | null,
  fallbackAnswerDurationMs: number
): {
  readonly previewDeadlinePerfMs: number;
  readonly answerDeadlinePerfMs: number;
  readonly answerDurationMs: number;
} {
  const nowPerf = getPerfNow();
  const durationMs =
    timing &&
    Number.isFinite(timing.answerDurationMs) &&
    timing.answerDurationMs > 0
      ? timing.answerDurationMs
      : fallbackAnswerDurationMs;
  const serverNowMs =
    timing?.serverOffsetMs !== undefined
      ? nowPerf + timing.serverOffsetMs
      : Date.parse(timing?.serverNowIso ?? "");
  const previewLeftMs = timing ? Date.parse(timing.previewEndsAtIso) - serverNowMs : NaN;
  const previewDeadlinePerfMs =
    nowPerf +
    (Number.isFinite(previewLeftMs)
      ? Math.min(MATCH_CONFIG.previewDurationMs, previewLeftMs)
      : MATCH_CONFIG.previewDurationMs);
  return {
    previewDeadlinePerfMs,
    answerDeadlinePerfMs: previewDeadlinePerfMs + durationMs,
    answerDurationMs: durationMs,
  };
}

export interface UseMatchFlowOptions {
  readonly mode: GameMode;
  /** The saved Casual topic: what a Casual match is about unless startMatch says otherwise. */
  readonly casualTopic?: QuestionTopic;
  /** The player picked another topic at Full Time. */
  readonly onSelectTopic?: (topic: QuestionTopic) => void;
  readonly theme: ThemeId;
  readonly equippedSkin: SkinDefinition | null;
  readonly stageDispatch: (command: StageCommand) => void;
  readonly getStagePlayback?: () => StagePlayback | undefined;
  readonly onSelectMode: (mode: GameMode) => void;
  readonly onToast: (message: string) => void;
  readonly onSoundEvent?: (event: MatchSoundEvent) => void;
  /** The server paid a match the player left early, so the balance changed. */
  readonly onCoinsPaid?: () => void;
  readonly onMatchCompleted?: (
    summary: MatchSummary,
    promptIds: readonly string[]
  ) => void;
  readonly dailyDateUtc?: string;
  readonly recentCasualPromptIds?: readonly string[];
  readonly onDailyAlreadyPlayed?: (details: {
    readonly existingMatchId: string;
    readonly summary?: MatchSummary;
    readonly completedHere: boolean;
  }) => void;
  readonly onDailyDateRolled?: (serverDailyDateUtc: string) => void;
  /** The numbers of the Ranked card are out of date. */
  readonly onRankedChanged?: () => void;
  readonly triviaRepo?: TriviaRepository;
  readonly matchRepo?: MatchRepository;
  readonly entityCatalog?: readonly AutocompleteEntity[];
  readonly catalog?: readonly AutocompleteEntity[];
}

export interface MatchFlowController {
  readonly engine: MatchEngineState;
  readonly ui: MatchUiState;
  readonly isInMatch: boolean;
  readonly currentPrompt: TriviaPromptPublic | null;
  readonly shots: readonly ShotEntry[];
  readonly hudShots: readonly ShotEntry[];
  readonly hudBaseScore: number;
  readonly hudSkinBonusScore: number;
  readonly inputValue: string;
  readonly setInputValue: (value: string) => void;
  readonly rawInputs: readonly string[];
  readonly suggestions: readonly AutocompleteSuggestion[];
  readonly answerSubstate: AnswerSubstate;
  readonly previewDeadlinePerfMs: number | null;
  readonly answerDeadlinePerfMs: number | null;
  readonly frozenMsLeft: number | null;
  readonly checkingSlow: boolean;
  readonly hintVisible: boolean;
  readonly extraTimeSeconds: number;
  readonly announcement: string;
  readonly rareExamples: Readonly<Record<string, PostMatchRareExample>>;
  readonly shareFallbackOpen: boolean;
  readonly shareText: string;
  readonly reportSheetOpen: boolean;
  readonly reportPromptIndex: number | null;
  readonly startMatch: (overrideMode?: GameMode, casualTopic?: QuestionTopic) => Promise<void>;
  readonly resumeRanked: (matchId: string) => Promise<void>;
  readonly submitRawAnswer: (text: string) => void;
  readonly submitSuggestion: (suggestion: AutocompleteSuggestion) => void;
  readonly retrySubmit: () => void;
  readonly requestHint: () => Promise<void>;
  readonly advancePrompt: (fromUserSkip?: boolean) => void;
  readonly openMenu: () => void;
  readonly closeMenu: () => void;
  readonly quitToLobby: () => void;
  readonly switchModeFromSummary: () => void;
  readonly playAgainFromSummary: () => void;
  /** What Play again asks about: the topic just played, until the player picks another. */
  readonly replayTopic: QuestionTopic;
  readonly selectReplayTopic: (topic: QuestionTopic) => void;
  readonly shareResult: () => Promise<void>;
  readonly shareCustomText: (text: string) => Promise<void>;
  readonly closeShareFallback: () => void;
  readonly openReportSheet: (promptIndex: number | null) => void;
  readonly closeReportSheet: () => void;
  readonly submitMissingAnswerReport: (input: {
    promptId: string;
    answer: string;
    note: string;
  }) => Promise<void>;
  readonly handleStageAnimationEvent: (event: StageAnimationEvent) => void;
  readonly handleStageContact: (event: StageContactEvent) => void;
}

export function useMatchFlow({
  mode,
  casualTopic = DEFAULT_QUESTION_TOPIC,
  onSelectTopic,
  theme,
  equippedSkin,
  stageDispatch,
  getStagePlayback,
  onSelectMode,
  onToast,
  onSoundEvent,
  onMatchCompleted,
  onCoinsPaid,
  dailyDateUtc,
  recentCasualPromptIds,
  onDailyAlreadyPlayed,
  onDailyDateRolled,
  onRankedChanged,
  triviaRepo: providedTriviaRepo,
  matchRepo: providedMatchRepo,
  entityCatalog,
  catalog,
}: UseMatchFlowOptions): MatchFlowController {
  const effectiveCatalog = entityCatalog ?? catalog ?? SYNTHETIC_ENTITY_CATALOG;
  const defaultTriviaRepo = useMemo(() => createLocalTriviaRepository(), []);
  const triviaRepo = providedTriviaRepo ?? defaultTriviaRepo;
  const defaultMatchRepo = useMemo(
    () => createLocalMatchRepository(triviaRepo),
    [triviaRepo]
  );
  const matchRepo = providedMatchRepo ?? defaultMatchRepo;
  const timedMatchRepo = matchRepo as ServerTimedMatchRepository;
  const hasServerTiming =
    typeof timedMatchRepo.advancePrompt === "function" &&
    typeof timedMatchRepo.getMatchTiming === "function";

  const [engine, dispatchEngine] = useReducer(matchReducer, undefined, () =>
    createInitialMatchState({ mode, theme, equippedSkin })
  );
  const [ui, dispatchUi] = useReducer(
    matchUiReducer,
    undefined,
    createInitialMatchUiState
  );

  const [inputValue, setInputValue] = useState("");
  const [rawInputs, setRawInputs] = useState<string[]>([]);
  const [previewDeadlinePerfMs, setPreviewDeadlinePerfMs] = useState<
    number | null
  >(null);
  const [answerDeadlinePerfMs, setAnswerDeadlinePerfMs] = useState<
    number | null
  >(null);
  const [frozenMsLeft, setFrozenMsLeft] = useState<number | null>(null);
  const [checkingSlow, setCheckingSlow] = useState(false);
  const [announcement, setAnnouncement] = useState("");
  const [rareExamples, setRareExamples] = useState<
    Readonly<Record<string, PostMatchRareExample>>
  >({});
  const [shareFallbackOpen, setShareFallbackOpen] = useState(false);
  const [shareFallbackTextOverride, setShareFallbackTextOverride] = useState<
    string | null
  >(null);
  const [reportSheetOpen, setReportSheetOpen] = useState(false);
  const [reportPromptIndex, setReportPromptIndex] = useState<number | null>(
    null
  );

  // Refs for race guards and latest callbacks without triggering effect thrash
  const sessionRef = useRef(0);
  const kickoffRef = useRef(false);
  const submittingRef = useRef(false);
  const advancingRef = useRef(false);
  const pendingServerAnswerDeadlineRef = useRef<number | null>(null);
  const pendingTimeoutRef = useRef<{
    readonly matchId: string;
    readonly session: number;
    readonly record: AnswerEvaluationResult;
  } | null>(null);
  const pendingTimeoutSyncRef = useRef<Promise<boolean> | null>(null);
  const lastDispatchedSeqRef = useRef(0);
  const firedTicksRef = useRef<Set<string>>(new Set());
  const contactFiredRunKeyRef = useRef<string | null>(null);
  const impactFiredRunKeyRef = useRef<string | null>(null);
  const engineRef = useRef(engine);
  const uiRef = useRef(ui);
  const inputValueRef = useRef(inputValue);
  const answerDeadlineRef = useRef(answerDeadlinePerfMs);
  const leaveDeadMatchRef = useRef<() => void>(() => {});
  const resyncMatchRef = useRef<() => void>(() => {});
  const stageDispatchRef = useRef(stageDispatch);
  const getStagePlaybackRef = useRef(getStagePlayback);
  const onSelectModeRef = useRef(onSelectMode);
  const onSelectTopicRef = useRef(onSelectTopic);
  const onToastRef = useRef(onToast);
  const onSoundEventRef = useRef(onSoundEvent);
  const onMatchCompletedRef = useRef(onMatchCompleted);
  const onCoinsPaidRef = useRef(onCoinsPaid);
  const onDailyAlreadyPlayedRef = useRef(onDailyAlreadyPlayed);
  const onDailyDateRolledRef = useRef(onDailyDateRolled);
  const onRankedChangedRef = useRef(onRankedChanged);
  /** Ranked matches the server still has to hear about. Going back into one takes it off. */
  const unfinishedRef = useRef(new Map<string, symbol>());
  const resumesRef = useRef<number | undefined>(undefined);
  const finishRankedLaterRef = useRef<
    (matchId: string, promptIds: readonly string[], options?: CompleteMatchOptions) => void
  >(() => {});
  const dailyDateUtcRef = useRef(dailyDateUtc);
  const recentCasualPromptIdsRef = useRef(recentCasualPromptIds);

  useEffect(() => {
    engineRef.current = engine;
    uiRef.current = ui;
    inputValueRef.current = inputValue;
    answerDeadlineRef.current = answerDeadlinePerfMs;
    stageDispatchRef.current = stageDispatch;
    getStagePlaybackRef.current = getStagePlayback;
    onSelectModeRef.current = onSelectMode;
    onSelectTopicRef.current = onSelectTopic;
    onToastRef.current = onToast;
    onSoundEventRef.current = onSoundEvent;
    onMatchCompletedRef.current = onMatchCompleted;
    onCoinsPaidRef.current = onCoinsPaid;
    onDailyAlreadyPlayedRef.current = onDailyAlreadyPlayed;
    onDailyDateRolledRef.current = onDailyDateRolled;
    onRankedChangedRef.current = onRankedChanged;
    dailyDateUtcRef.current = dailyDateUtc;
    recentCasualPromptIdsRef.current = recentCasualPromptIds;
  });

  useEffect(() => () => {
    sessionRef.current += 1;
  }, []);

  // The picture is optional: if drawing fails, the match goes on with the clip's timing alone.
  const sendToStage = useCallback((command: StageCommand) => {
    try {
      stageDispatchRef.current(command);
    } catch (error) {
      console.error("The stage could not run a command.", error);
    }
  }, []);

  const isInMatch = isMatchUiInActiveMatch(ui.beat);
  const currentPrompt = engine.prompts[engine.currentPromptIndex] ?? null;

  const extraTimeSeconds = useMemo(() => {
    if (!engine.skinBonusActive) {
      return 0;
    }
    return Math.max(
      0,
      Math.round((engine.answerDurationMs - MATCH_CONFIG.answerDurationMs) / 1000)
    );
  }, [engine.answerDurationMs, engine.skinBonusActive]);

  const hintVisible = Boolean(
    ui.beat === "answering_typing" &&
      currentPrompt?.hintMetadataAvailable &&
      hasAvailableMatchHint(engine.mode, engine.equippedSkin, engine.hintUsed)
  );

  const suggestions = useMemo<readonly AutocompleteSuggestion[]>(() => {
    if (ui.beat !== "answering_typing" || inputValue.trim().length === 0) {
      return [];
    }
    const targetCategory =
      currentPrompt?.answerEntityType ?? currentPrompt?.category;
    const categoryFilter =
      targetCategory && DIRECT_ENTITY_CATEGORIES.has(targetCategory)
        ? targetCategory
        : undefined;
    return rankAutocompleteSuggestions(inputValue, effectiveCatalog, {
      limit: 8,
      category: categoryFilter,
      context: currentPrompt?.context,
    });
  }, [ui.beat, inputValue, currentPrompt, effectiveCatalog]);

  const shots = useMemo<readonly ShotEntry[]>(() => {
    const total = engine.totalPrompts || MATCH_CONFIG.promptsPerMatch;
    const entries: ShotEntry[] = [];
    for (let i = 0; i < total; i += 1) {
      const result = engine.results[i];
      if (result) {
        if (result.outcome === "miss") {
          entries.push({ status: "miss" });
        } else {
          entries.push({
            status: "goal",
            tier: result.outcome,
            points: result.basePoints,
          });
        }
      } else if (isInMatch && i === engine.currentPromptIndex) {
        entries.push({ status: "current" });
      } else {
        entries.push({ status: "upcoming" });
      }
    }
    return entries;
  }, [engine.totalPrompts, engine.results, engine.currentPromptIndex, isInMatch]);

  // The engine commits results on lock-in. Publish the current shot to the HUD
  // only once the stage hits impact, including the completion/timing fallbacks.
  const withheldResult = ui.beat === "reveal_awaiting_impact"
    ? engine.results[engine.currentPromptIndex]
    : undefined;
  const hudShots = useMemo<readonly ShotEntry[]>(() =>
    withheldResult
      ? shots.map((shot, index) =>
          index === engine.currentPromptIndex ? { status: "current" } : shot
        )
      : shots,
  [withheldResult, shots, engine.currentPromptIndex]);
  const hudBaseScore = engine.baseScore - (withheldResult?.basePoints ?? 0);
  const hudSkinBonusScore = engine.skinBonusScore - (withheldResult?.skinBonusPoints ?? 0);

  const answerSubstate = useMemo<AnswerSubstate>(() => {
    switch (ui.beat) {
      case "preview":
        return "locked";
      case "answering_typing":
        return "ready";
      case "answering_submitting":
        return "submitting";
      case "reveal_playing":
      case "reveal_holding":
        return ui.verdictOutcome ?? "locked";
      default:
        return "locked";
    }
  }, [ui.beat, ui.verdictOutcome]);

  // Dispatch pending stage commands exactly once per new stageCommandSeq
  useEffect(() => {
    if (
      engine.stageCommandSeq > lastDispatchedSeqRef.current &&
      engine.pendingStageCommand
    ) {
      lastDispatchedSeqRef.current = engine.stageCommandSeq;
      sendToStage(engine.pendingStageCommand);
    }
  }, [engine.stageCommandSeq, engine.pendingStageCommand, sendToStage]);

  // 1. Preview phase timer (3s) -> BEGIN_ANSWERING
  useEffect(() => {
    if (ui.beat !== "preview" || previewDeadlinePerfMs === null) {
      return;
    }

    const promptIndex = ui.promptIndex;

    const triggerKickoff = () => {
      if (
        uiRef.current.beat !== "preview" ||
        uiRef.current.promptIndex !== promptIndex
      ) {
        return;
      }
      const nowEpoch = Date.now();
      const nowPerf = getPerfNow();
      const answerMs = engineRef.current.answerDurationMs;
      const nextAnswerDeadlinePerfMs =
        pendingServerAnswerDeadlineRef.current ?? nowPerf + answerMs;
      pendingServerAnswerDeadlineRef.current = null;
      dispatchEngine({ type: "BEGIN_ANSWERING", nowMs: nowEpoch });
      setAnswerDeadlinePerfMs(nextAnswerDeadlinePerfMs);
      setFrozenMsLeft(null);
      dispatchUi({ type: "PREVIEW_ENDED", promptIndex });
      onSoundEventRef.current?.({ type: "kickoff_whistle" });
      const secondsLeft = Math.round(Math.max(0, nextAnswerDeadlinePerfMs - nowPerf) / 1000);
      const topicLabel = getFocusedTopicLabel(engineRef.current.mode, engineRef.current.topic);
      setAnnouncement(`Kick off. ${topicLabel ? `${topicLabel}. ` : ""}${secondsLeft} seconds.`);
    };

    const remaining = previewDeadlinePerfMs - getPerfNow();
    if (remaining <= 0) {
      const immediate = window.setTimeout(triggerKickoff, 0);
      return () => window.clearTimeout(immediate);
    }

    const timerId = window.setTimeout(triggerKickoff, remaining);
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        if (previewDeadlinePerfMs - getPerfNow() <= 0) {
          window.clearTimeout(timerId);
          triggerKickoff();
        }
      }
    };
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      window.clearTimeout(timerId);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [ui.beat, ui.promptIndex, previewDeadlinePerfMs]);

  useEffect(() => {
    if (!ui.kickoffPlateVisible) {
      return;
    }
    const timer = window.setTimeout(() => {
      dispatchUi({ type: "HIDE_KICKOFF_PLATE" });
    }, MATCH_UI_TIMING.kickoffPlateHoldMs + MATCH_UI_TIMING.kickoffPlateFadeMs);
    return () => window.clearTimeout(timer);
  }, [ui.kickoffPlateVisible, ui.promptIndex]);

  const syncPendingTimeout = useCallback(
    async (session: number): Promise<boolean> => {
      if (pendingTimeoutSyncRef.current) {
        const prevResult = await pendingTimeoutSyncRef.current;
        if (prevResult || !pendingTimeoutRef.current || pendingTimeoutRef.current.session !== session) {
          return prevResult;
        }
      }

      const pending = pendingTimeoutRef.current;
      if (!pending || pending.session !== session) {
        return true;
      }

      const retryDelays = [250, 750];
      const runSync = (async (): Promise<boolean> => {
        let attempt = 0;
        while (
          sessionRef.current === session &&
          pendingTimeoutRef.current === pending
        ) {
          try {
            await matchRepo.recordAnswerResult(pending.matchId, pending.record);
            if (pendingTimeoutRef.current === pending) {
              pendingTimeoutRef.current = null;
            }
            return true;
          } catch {
            if (
              sessionRef.current !== session ||
              pendingTimeoutRef.current !== pending
            ) {
              return false;
            }
            const delayMs = retryDelays[attempt];
            if (delayMs === undefined) {
              // Keep pendingTimeoutRef populated so advancePrompt/completeMatch retries before advancing.
              return false;
            }
            attempt += 1;
            await new Promise((resolve) => window.setTimeout(resolve, delayMs));
          }
        }
        return pendingTimeoutRef.current === null;
      })();

      const tracked = runSync.finally(() => {
        if (pendingTimeoutSyncRef.current === tracked) {
          pendingTimeoutSyncRef.current = null;
        }
      });
      pendingTimeoutSyncRef.current = tracked;
      return tracked;
    },
    [matchRepo]
  );

  // Timeout handler shared by timer + visibility resync
  const triggerTimeout = useCallback((promptIndex: number) => {
    if (
      submittingRef.current ||
      uiRef.current.beat !== "answering_typing" ||
      uiRef.current.promptIndex !== promptIndex
    ) {
      return;
    }
    const currentEngine = engineRef.current;
    const typed = inputValueRef.current;
    const nowEpoch = Date.now();
    const session = sessionRef.current;

    // Pick the miss clip once so stage playback and server Full Time summary always match.
    const { animation: chosenMiss } = selectNextGoalAnimation(
      currentEngine.animationSelector,
      "miss"
    );

    setFrozenMsLeft(0);
    setRawInputs((prev) => {
      const next = [...prev];
      next[promptIndex] = typed;
      return next;
    });

    dispatchUi({ type: "TIMED_OUT", promptIndex });
    dispatchEngine({
      type: "TIMEOUT_PROMPT",
      nowMs: nowEpoch,
      rawInput: typed,
      animationId: chosenMiss.id,
    });
    onSoundEventRef.current?.({ type: "time_up" });
    setAnnouncement("Time's up");

    if (currentEngine.matchId && currentEngine.prompts[promptIndex]) {
      const prompt = currentEngine.prompts[promptIndex]!;
      const timeoutRecord: AnswerEvaluationResult = {
        promptId: prompt.id,
        promptIndex,
        isCorrect: false,
        normalizedInput: "",
        matchedCanonicalName: null,
        outcome: "miss",
        basePoints: 0,
        skinBonusPoints: 0,
        totalPoints: 0,
        communityPickPercentage: null,
        animationId: chosenMiss.id,
        timedOut: true,
        evaluatedAtIso: new Date(nowEpoch).toISOString(),
      };
      pendingTimeoutRef.current = {
        matchId: currentEngine.matchId,
        session,
        record: timeoutRecord,
      };
      void syncPendingTimeout(session);
    }
  }, [syncPendingTimeout]);

  // 2. Answering deadline timer + 10s / 5s announcements + critical ticks
  useEffect(() => {
    if (ui.beat !== "answering_typing" || answerDeadlinePerfMs === null) {
      return;
    }

    const promptIndex = ui.promptIndex;
    const timers: number[] = [];

    const scheduleTimers = () => {
      while (timers.length > 0) {
        const id = timers.pop();
        if (id !== undefined) {
          window.clearTimeout(id);
        }
      }

      const now = getPerfNow();
      const msLeft = answerDeadlinePerfMs - now;

      if (msLeft <= 0) {
        timers.push(window.setTimeout(() => triggerTimeout(promptIndex), 0));
        return;
      }

      // 10s warning announcement
      if (msLeft > 10_000) {
        timers.push(
          window.setTimeout(() => {
            if (uiRef.current.beat === "answering_typing") {
              setAnnouncement("10 seconds");
            }
          }, msLeft - 10_000)
        );
      }

      // 5s critical announcement
      if (msLeft > 5_000) {
        timers.push(
          window.setTimeout(() => {
            if (uiRef.current.beat === "answering_typing") {
              setAnnouncement("5 seconds");
            }
          }, msLeft - 5_000)
        );
      }

      // Critical tick sounds at 5, 4, 3, 2, 1 seconds (strictly once per whole second)
      const tickSeconds: readonly (1 | 2 | 3 | 4 | 5)[] = [5, 4, 3, 2, 1];
      for (const sec of tickSeconds) {
        const delay = msLeft - sec * 1000;
        if (delay >= 0) {
          timers.push(
            window.setTimeout(() => {
              if (uiRef.current.beat !== "answering_typing") {
                return;
              }
              const tickKey = `${engineRef.current.matchId ?? "m"}:${promptIndex}:${sec}`;
              if (firedTicksRef.current.has(tickKey)) {
                return;
              }
              firedTicksRef.current.add(tickKey);
              onSoundEventRef.current?.({ type: "tick", secondsLeft: sec });
            }, delay)
          );
        }
      }

      // Hard deadline timeout
      timers.push(window.setTimeout(() => triggerTimeout(promptIndex), msLeft));
    };

    scheduleTimers();

    const onVisible = () => {
      if (document.visibilityState === "visible") {
        scheduleTimers();
      }
    };
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      while (timers.length > 0) {
        const id = timers.pop();
        if (id !== undefined) {
          window.clearTimeout(id);
        }
      }
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [ui.beat, ui.promptIndex, answerDeadlinePerfMs, triggerTimeout]);

  // 3. Contact, impact & stage-complete handlers + safe fallbacks
  const triggerKickContact = useCallback((animationId?: GoalAnimationId) => {
    const currentUi = uiRef.current;
    if (
      currentUi.beat !== "reveal_awaiting_impact" &&
      currentUi.beat !== "reveal_playing"
    ) {
      return;
    }
    const lastResult = engineRef.current.lastResult;
    if (!lastResult) {
      return;
    }
    if (animationId && lastResult.animationId !== animationId) {
      return;
    }
    const runKey = `${engineRef.current.matchId ?? "m"}:${currentUi.promptIndex}`;
    if (contactFiredRunKeyRef.current === runKey) {
      return;
    }
    contactFiredRunKeyRef.current = runKey;
    // Leaving the tab settles the shot at once. Its sounds would play over whatever the player opened.
    if (document.hidden) {
      return;
    }
    onSoundEventRef.current?.({
      type: "kick_contact",
      outcome: lastResult.outcome,
    });
  }, []);

  const handleStageContact = useCallback(
    (event: StageContactEvent) => {
      triggerKickContact(event.animationId);
    },
    [triggerKickContact]
  );

  const handleImpact = useCallback(() => {
    const currentUi = uiRef.current;
    if (currentUi.beat !== "reveal_awaiting_impact") {
      return;
    }
    const lastResult = engineRef.current.lastResult;
    const runKey = `${engineRef.current.matchId ?? "m"}:${currentUi.promptIndex}`;
    if (impactFiredRunKeyRef.current === runKey) {
      return;
    }
    impactFiredRunKeyRef.current = runKey;
    if (lastResult) {
      // Ensure kick contact plays once before impact if stage didn't emit contact earlier.
      triggerKickContact(lastResult.animationId);
    }
    dispatchUi({
      type: "STAGE_IMPACT",
      promptIndex: currentUi.promptIndex,
      nowPerfMs: getPerfNow(),
    });
    if (lastResult) {
      const sound: MatchSoundEvent =
        lastResult.outcome === "miss"
          ? { type: "miss", animationId: lastResult.animationId ?? null }
          : { type: "goal", tier: lastResult.outcome };
      if (!document.hidden) {
        onSoundEventRef.current?.(sound);
      }
      setAnnouncement(
        buildResultAnnouncement(lastResult, engineRef.current.skinBonusActive)
      );
    }
  }, [triggerKickContact]);

  const handleComplete = useCallback(() => {
    const currentUi = uiRef.current;
    if (
      currentUi.beat !== "reveal_awaiting_impact" &&
      currentUi.beat !== "reveal_playing"
    ) {
      return;
    }
    if (currentUi.beat === "reveal_awaiting_impact") {
      handleImpact();
    }
    dispatchUi({
      type: "STAGE_COMPLETE",
      promptIndex: currentUi.promptIndex,
      nowPerfMs: getPerfNow(),
      hidden: typeof document !== "undefined" ? document.hidden : false,
    });
  }, [handleImpact]);

  const handleStageAnimationEvent = useCallback(
    (event: StageAnimationEvent) => {
      if (event.animationId !== engineRef.current.lastResult?.animationId) {
        return;
      }
      if (event.type === "touch") {
        // Silent dribble touch: stage-clock driven only (no wall-clock fallback).
        const beat = uiRef.current.beat;
        if (beat === "reveal_awaiting_impact" || beat === "reveal_playing") {
          onSoundEventRef.current?.({ type: "ball_touch" });
        }
      } else if (event.type === "cue" && event.cueId) {
        const beat = uiRef.current.beat;
        if (
          beat === "reveal_awaiting_impact" ||
          beat === "reveal_playing" ||
          beat === "reveal_holding"
        ) {
          const outcome = engineRef.current.lastResult?.outcome;
          onSoundEventRef.current?.({
            type: "stage_cue",
            cueId: event.cueId,
            ...(outcome && outcome !== "miss" ? { tier: outcome } : {}),
          });
        }
      } else if (event.type === "contact") {
        triggerKickContact(event.animationId);
      } else if (event.type === "impact") {
        handleImpact();
      } else if (event.type === "complete") {
        handleComplete();
      }
    },
    [triggerKickContact, handleImpact, handleComplete]
  );

  const revealActive =
    ui.beat === "reveal_awaiting_impact" || ui.beat === "reveal_playing";
  const animationId = engine.lastResult?.animationId;
  const rigKind = isBearRig(engine.equippedSkin?.rig ?? null) ? "bear" : "striker";

  // Live playback owns all beats. Wall time only detects lost playback or
  // supplies the clip timeline after the renderer becomes unavailable.
  useEffect(() => {
    if (!revealActive || !animationId) {
      return;
    }
    const timeline = getBackViewTimeline(animationId, rigKind);
    const bootDeadlineMs = getPerfNow() + timeline.durationMs;
    const timeoutMs = MATCH_UI_TIMING.stageProgressTimeoutMs;
    let lastElapsedMs = -1;
    let watchdog: number | undefined;
    let fallbackTimers: number[] = [];

    function clearTimers() {
      window.clearTimeout(watchdog);
      fallbackTimers.forEach((timer) => window.clearTimeout(timer));
    }

    function finishWithoutStage() {
      clearTimers();
      // Clear any paused or queued clip before claiming its remaining beats.
      sendToStage({ type: "RESET_STAGE" });
      handleComplete();
    }

    function checkPlayback(initial = false) {
      if (document.hidden) {
        finishWithoutStage();
        return;
      }
      let playback: StagePlayback | undefined;
      try {
        playback = getStagePlaybackRef.current?.();
      } catch {
        // Same as no renderer: the clip timeline takes over below.
      }
      if (!playback || playback.status === "unavailable") {
        fallbackTimers = [
          window.setTimeout(() => triggerKickContact(animationId), timeline.contactTimeMs),
          window.setTimeout(handleImpact, timeline.impactAtMs),
          window.setTimeout(handleComplete, timeline.durationMs),
        ];
        return;
      }
      const elapsedMs =
        playback.status === "playing" && playback.animationId === animationId
          ? playback.elapsedMs
          : -1;
      const isProgressing = elapsedMs > lastElapsedMs;
      lastElapsedMs = elapsedMs;
      const bootTimeLeftMs = bootDeadlineMs - getPerfNow();
      const isWaitingForBoot = playback.status === "booting" && bootTimeLeftMs > 0;
      if (initial || isProgressing || isWaitingForBoot) {
        const delayMs = isWaitingForBoot ? Math.min(timeoutMs, bootTimeLeftMs) : timeoutMs;
        watchdog = window.setTimeout(checkPlayback, Math.ceil(delayMs));
      } else {
        finishWithoutStage();
      }
    }

    function onVisibilityChange() {
      if (document.hidden) {
        finishWithoutStage();
      }
    }

    checkPlayback(true);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      clearTimers();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [
    revealActive,
    ui.promptIndex,
    animationId,
    rigKind,
    triggerKickContact,
    handleImpact,
    handleComplete,
    sendToStage,
  ]);

  // 4. Advance prompt (or finalize summary after prompt 7)
  const advancePrompt = useCallback(
    (fromUserSkip = false) => {
      const currentUi = uiRef.current;
      const currentEngine = engineRef.current;

      if (
        advancingRef.current ||
        (currentUi.beat !== "reveal_playing" &&
          currentUi.beat !== "reveal_holding")
      ) {
        return;
      }

      if (
        fromUserSkip &&
        currentUi.impactAtPerfMs !== null &&
        getPerfNow() - currentUi.impactAtPerfMs < MATCH_UI_TIMING.skipGuardMs
      ) {
        return;
      }

      advancingRef.current = true;
      const session = sessionRef.current;
      const promptIndex = currentUi.promptIndex;

      const nextIndex = promptIndex + 1;
      if (nextIndex < currentEngine.totalPrompts) {
        if (hasServerTiming && currentEngine.matchId && timedMatchRepo.advancePrompt) {
          const matchId = currentEngine.matchId;
          const fallbackDurationMs = currentEngine.answerDurationMs;
          const advanceServerPrompt = timedMatchRepo.advancePrompt;
          void (async () => {
            try {
              if (pendingTimeoutRef.current || pendingTimeoutSyncRef.current) {
                await syncPendingTimeout(session);
              }
              if (sessionRef.current !== session) {
                return;
              }
              const advanced = await advanceServerPrompt(matchId, promptIndex);
              if (sessionRef.current !== session) {
                return;
              }
              if (advanced.currentPromptIndex !== nextIndex) {
                if (
                  currentEngine.mode === "daily" ||
                  currentEngine.mode === "ranked"
                ) {
                  resyncMatchRef.current();
                } else {
                  onToastRef.current("Couldn't advance to the next question. Try again.");
                }
                return;
              }
              const nextPrompt =
                advanced.prompt ?? engineRef.current.prompts[nextIndex];
              if (!nextPrompt) {
                if (
                  currentEngine.mode === "daily" ||
                  currentEngine.mode === "ranked"
                ) {
                  resyncMatchRef.current();
                } else {
                  onToastRef.current("Couldn't advance to the next question. Try again.");
                }
                return;
              }

              sendToStage({ type: "RESET_STAGE" });
              const deadlines = resolvePerfDeadlines(
                advanced,
                fallbackDurationMs
              );
              pendingServerAnswerDeadlineRef.current =
                deadlines.answerDeadlinePerfMs;

              dispatchUi({ type: "ADVANCE_REQUESTED", promptIndex });
              dispatchEngine({
                type: "ADVANCE_PROMPT",
                nowMs: Date.now(),
                nextPrompt,
              });
              onSoundEventRef.current?.({ type: "prompt_preview" });
              setInputValue("");
              setFrozenMsLeft(null);
              setAnswerDeadlinePerfMs(null);
              setPreviewDeadlinePerfMs(deadlines.previewDeadlinePerfMs);

              setAnnouncement(
                `Question ${nextIndex + 1} of ${engineRef.current.totalPrompts}. ${
                  PROMPT_CATEGORY_SPOKEN[nextPrompt.category]
                }. Get ready.`
              );
            } catch (error) {
              if (sessionRef.current === session) {
                if (isMatchGone(error)) {
                  leaveDeadMatchRef.current();
                } else if (
                  (currentEngine.mode === "daily" ||
                    currentEngine.mode === "ranked") &&
                  isOutOfStep(error)
                ) {
                  resyncMatchRef.current();
                } else {
                  onToastRef.current("Couldn't advance to the next question. Try again.");
                }
              }
            } finally {
              if (sessionRef.current === session) {
                advancingRef.current = false;
              }
            }
          })();
          return;
        }

        sendToStage({ type: "RESET_STAGE" });
        dispatchUi({ type: "ADVANCE_REQUESTED", promptIndex });
        const nowEpoch = Date.now();
        dispatchEngine({ type: "ADVANCE_PROMPT", nowMs: nowEpoch });
        onSoundEventRef.current?.({ type: "prompt_preview" });

        setInputValue("");
        setFrozenMsLeft(null);
        setAnswerDeadlinePerfMs(null);
        pendingServerAnswerDeadlineRef.current = null;
        setPreviewDeadlinePerfMs(getPerfNow() + MATCH_CONFIG.previewDurationMs);

        const nextPrompt = currentEngine.prompts[nextIndex];
        if (nextPrompt) {
          setAnnouncement(
            `Question ${nextIndex + 1} of ${currentEngine.totalPrompts}. ${
              PROMPT_CATEGORY_SPOKEN[nextPrompt.category]
            }. Get ready.`
          );
        }
        window.setTimeout(() => {
          if (sessionRef.current === session) {
            advancingRef.current = false;
          }
        }, 0);
        return;
      }

      // Finalizing match -> Full time
      sendToStage({ type: "RESET_STAGE" });
      dispatchUi({ type: "ADVANCE_REQUESTED", promptIndex });
      const finalWhistle = { type: "ADVANCE_PROMPT", nowMs: Date.now() } as const;
      dispatchEngine(finalWhistle);
      // The screen's own result at once: the answer below may come before React has drawn again.
      const localSummary = matchReducer(currentEngine, finalWhistle).summary;

      const matchId = currentEngine.matchId;
      const matchMode = currentEngine.mode;
      const promptIds = currentEngine.prompts.map((p) => p.id);

      void (async () => {
        try {
          if (pendingTimeoutRef.current || pendingTimeoutSyncRef.current) {
            await syncPendingTimeout(session);
          }
          if (sessionRef.current !== session) {
            return;
          }
          const [confirmedSummary, examples] = await Promise.all([
            matchId
              ? matchRepo.completeMatch(matchId).catch(() => null)
              : Promise.resolve(null),
            triviaRepo
              .getPostMatchRareExamples(matchMode, promptIds)
              .catch(() => ({})),
          ]);
          if (sessionRef.current !== session) {
            return;
          }
          // The rating and the coins exist only once the server has answered.
          const unconfirmed = !confirmedSummary && hasServerTiming && matchId !== null;
          const persistedSummary =
            confirmedSummary ??
            (unconfirmed && matchMode === "ranked" && localSummary
              ? { ...localSummary, provisional: true }
              : null);
          if (persistedSummary) {
            dispatchEngine({
              type: "SYNC_SUMMARY",
              summary: persistedSummary,
            });
          }
          if (unconfirmed && matchMode === "ranked") {
            finishRankedLaterRef.current(matchId, promptIds);
          }
          setRareExamples(examples);
          dispatchUi({ type: "MATCH_COMPLETED" });
          onSoundEventRef.current?.({ type: "full_time_whistle" });
          const fallbackSummary = localSummary;
          const finalSummary = persistedSummary
            ? persistedSummary
            : fallbackSummary && hasServerTiming && matchId && matchMode === "daily"
              ? { ...fallbackSummary, provisional: true }
              : fallbackSummary;
          const total = finalSummary?.totalScore ?? engineRef.current.totalScore;
          setAnnouncement(`Full time. Total ${total}.`);
          if (finalSummary) {
            onMatchCompletedRef.current?.(finalSummary, promptIds);
          }
        } finally {
          if (sessionRef.current === session) {
            advancingRef.current = false;
          }
        }
      })();
    },
    [hasServerTiming, matchRepo, sendToStage, syncPendingTimeout, timedMatchRepo, triviaRepo]
  );

  // 5. Reveal reading hold auto-advance timer + visibility pause/resume
  useEffect(() => {
    if (ui.beat !== "reveal_holding") {
      return;
    }

    const onVisibilityChange = () => {
      if (document.hidden) {
        dispatchUi({ type: "PAUSE_HOLD", nowPerfMs: getPerfNow() });
      } else {
        dispatchUi({ type: "RESUME_HOLD", nowPerfMs: getPerfNow() });
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    if (ui.holdPaused) {
      return () => {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      };
    }

    const timer = window.setTimeout(() => {
      advancePrompt(false);
    }, Math.max(0, ui.holdRemainingMs));

    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [ui.beat, ui.holdPaused, ui.holdRemainingMs, ui.promptIndex, advancePrompt]);

  // 6. Start or resume a match
  const enterMatch = useCallback(
    (match: MatchState) => {
      const isResync = isMatchUiInActiveMatch(uiRef.current.beat);
      unfinishedRef.current.delete(match.matchId);
      resumesRef.current = match.resumes;
      // The server puts another skin on when the player does not own the one he asked for.
      const matchSkin = equippedSkin?.id === match.equippedSkinId ? equippedSkin
        : SKIN_ROSTER.find((skin) => skin.id === match.equippedSkinId) ?? equippedSkin;
      const nowEpoch = Date.now();
      const serverTiming =
        hasServerTiming && timedMatchRepo.getMatchTiming
          ? timedMatchRepo.getMatchTiming(match.matchId)
          : null;
      const deadlines = resolvePerfDeadlines(
        serverTiming,
        getEffectiveAnswerDurationMs(match.mode, matchSkin)
      );

      firedTicksRef.current.clear();
      contactFiredRunKeyRef.current = null;
      impactFiredRunKeyRef.current = null;
      setRareExamples({});
      setInputValue("");
      setRawInputs(getPlayedInputs(match));
      setFrozenMsLeft(null);
      setCheckingSlow(false);
      setAnswerDeadlinePerfMs(null);
      pendingServerAnswerDeadlineRef.current = serverTiming
        ? deadlines.answerDeadlinePerfMs
        : null;
      pendingTimeoutRef.current = null;
      pendingTimeoutSyncRef.current = null;
      setPreviewDeadlinePerfMs(deadlines.previewDeadlinePerfMs);
      submittingRef.current = false;
      advancingRef.current = false;

      if (isResync) {
        sendToStage({ type: "RESET_STAGE" });
        dispatchUi({ type: "QUIT_TO_LOBBY" });
      }
      dispatchEngine({
        type: "START_MATCH",
        matchId: match.matchId,
        mode: match.mode,
        theme,
        topic: match.topic,
        prompts: match.prompts,
        totalPrompts: match.totalPrompts,
        equippedSkin: matchSkin,
        nowMs: nowEpoch,
        dailyDateUtc: match.dailyDateUtc,
        answerDurationMs: serverTiming?.answerDurationMs,
        results: match.results,
        currentPromptIndex: match.currentPromptIndex,
      });
      dispatchUi({
        type: "MATCH_STARTED",
        totalPrompts: match.totalPrompts,
        promptIndex: match.currentPromptIndex,
      });
      onSoundEventRef.current?.({ type: "prompt_preview" });

      const prompt = match.prompts[match.currentPromptIndex];
      if (prompt) {
        setAnnouncement(
          `Question ${match.currentPromptIndex + 1} of ${match.totalPrompts}. ${
            PROMPT_CATEGORY_SPOKEN[prompt.category]
          }. Get ready.`
        );
      }
    },
    [theme, equippedSkin, hasServerTiming, timedMatchRepo, sendToStage]
  );

  /**
   * A Ranked match whose last request was lost: asks again until the server has it.
   * Asking twice is safe, the server finishes a match once.
   */
  const finishRankedLater = useCallback(
    (matchId: string, promptIds: readonly string[], options?: CompleteMatchOptions) => {
      const token = Symbol(matchId);
      unfinishedRef.current.set(matchId, token);
      const isWaiting = () => unfinishedRef.current.get(matchId) === token;
      void (async () => {
        for (const delayMs of FINISH_RETRY_DELAYS_MS) {
          await new Promise((resolve) => window.setTimeout(resolve, delayMs));
          if (!isWaiting()) return;
          try {
            const summary = await matchRepo.completeMatch(matchId, options);
            if (!isWaiting()) return;
            unfinishedRef.current.delete(matchId);
            // Does nothing when another match is on the screen by now.
            dispatchEngine({ type: "SYNC_SUMMARY", summary });
            onMatchCompletedRef.current?.(summary, promptIds);
            return;
          } catch (error) {
            // Refused for good, for example because the match went on in another tab.
            if (isRefused(error)) {
              onRankedChangedRef.current?.();
              return;
            }
          }
        }
      })();
    },
    [matchRepo]
  );
  useEffect(() => {
    finishRankedLaterRef.current = finishRankedLater;
  }, [finishRankedLater]);
  useEffect(
    () => () => {
      unfinishedRef.current = new Map();
    },
    []
  );

  /** Full Time of a match that was finished without this screen. */
  const showFullTime = useCallback(
    (match: MatchState, summary: MatchSummary) => {
      const promptIds = match.prompts.map((prompt) => prompt.id);
      sendToStage({ type: "RESET_STAGE" });
      setRawInputs(getPlayedInputs(match));
      setRareExamples({});
      dispatchEngine({
        type: "START_MATCH",
        matchId: match.matchId,
        mode: match.mode,
        theme,
        topic: match.topic,
        prompts: match.prompts,
        totalPrompts: match.totalPrompts,
        equippedSkin: SKIN_ROSTER.find((skin) => skin.id === match.equippedSkinId) ?? equippedSkin,
        nowMs: Date.now(),
        results: summary.results,
        currentPromptIndex: match.currentPromptIndex,
        summary,
      });
      dispatchUi({ type: "SUMMARY_SHOWN", totalPrompts: match.totalPrompts });
      setAnnouncement(`Full time. Total ${summary.totalScore}.`);
      onMatchCompletedRef.current?.(summary, promptIds);
      const session = sessionRef.current;
      void triviaRepo.getPostMatchRareExamples(match.mode, promptIds).then(
        (examples) => {
          if (sessionRef.current === session) setRareExamples(examples);
        },
        () => {}
      );
    },
    [theme, equippedSkin, sendToStage, triviaRepo]
  );

  /** Clears the match on this screen. The server's copy is left as it is. */
  const leaveMatch = useCallback(() => {
    sessionRef.current += 1;
    submittingRef.current = false;
    advancingRef.current = false;
    kickoffRef.current = false;
    pendingServerAnswerDeadlineRef.current = null;
    pendingTimeoutRef.current = null;
    pendingTimeoutSyncRef.current = null;
    firedTicksRef.current.clear();
    contactFiredRunKeyRef.current = null;
    impactFiredRunKeyRef.current = null;
    setInputValue("");
    setFrozenMsLeft(null);
    setPreviewDeadlinePerfMs(null);
    setAnswerDeadlinePerfMs(null);
    setCheckingSlow(false);
    setRareExamples({});
    dispatchUi({ type: "QUIT_TO_LOBBY" });
    dispatchEngine({ type: "ABORT_MATCH" });
  }, []);

  /** Continues an interrupted Daily or Ranked match from the server's current prompt, with the server's clock. */
  const resumeServerMatch = useCallback(
    async (matchId: string, targetMode: "daily" | "ranked", session: number) => {
      try {
        if (!matchRepo.resumeMatch) {
          throw new Error("This repository cannot resume a match.");
        }
        const resumed = await matchRepo.resumeMatch(matchId);
        if (sessionRef.current !== session) {
          return;
        }
        if (resumed.results.length < resumed.totalPrompts) {
          enterMatch(resumed);
          return;
        }
        // Every prompt was played. Only the final whistle was missing.
        const summary = await matchRepo.completeMatch(matchId);
        if (sessionRef.current !== session) {
          return;
        }
        if (targetMode === "ranked") {
          showFullTime(resumed, summary);
          return;
        }
        leaveMatch();
        onDailyAlreadyPlayedRef.current?.({
          existingMatchId: matchId,
          summary,
          completedHere: true,
        });
        onToastRef.current("Full time. Today's Daily is complete.");
      } catch (error) {
        if (sessionRef.current !== session) {
          return;
        }
        if (targetMode === "ranked" && isMatchGone(error)) {
          // It ended on another device, by the clock, or while the page was loading: show how.
          const ended = await Promise.all([matchRepo.getMatch(matchId), matchRepo.completeMatch(matchId)]).catch(() => null);
          if (sessionRef.current !== session) return;
          if (ended?.[0]) {
            showFullTime(ended[0], ended[1]);
            return;
          }
        }
        leaveMatch();
        if (targetMode === "daily") {
          // Reads the attempt back from the server, so the lobby shows where it stands.
          onDailyAlreadyPlayedRef.current?.({ existingMatchId: matchId, completedHere: false });
          onToastRef.current(
            isMatchGone(error)
              ? "You've already played today's Daily."
              : "Couldn't resume your Daily. Try again."
          );
        } else {
          onRankedChangedRef.current?.();
          onToastRef.current(
            isMatchGone(error)
              ? "That Ranked match has already ended."
              : "Couldn't resume your Ranked match. Try again."
          );
        }
      }
    },
    [enterMatch, leaveMatch, matchRepo, showFullTime]
  );

  useEffect(() => {
    resyncMatchRef.current = () => {
      const { matchId, mode: activeMode } = engineRef.current;
      if (matchId && (activeMode === "daily" || activeMode === "ranked")) {
        void resumeServerMatch(matchId, activeMode, ++sessionRef.current);
      }
    };
  }, [resumeServerMatch]);

  /** Goes back into this Ranked match and never starts a new one, also when it has ended meanwhile. */
  const resumeRanked = useCallback(
    async (matchId: string) => {
      if (kickoffRef.current || uiRef.current.beat !== "lobby") return;
      kickoffRef.current = true;
      const session = ++sessionRef.current;
      dispatchUi({ type: "KICK_OFF_REQUESTED" });
      await resumeServerMatch(matchId, "ranked", session);
      if (sessionRef.current === session) kickoffRef.current = false;
    },
    [resumeServerMatch]
  );

  const startMatch = useCallback(
    async (overrideMode?: GameMode, topicOverride?: QuestionTopic) => {
      const { beat } = uiRef.current;
      if (kickoffRef.current || (beat !== "lobby" && beat !== "summary")) {
        return;
      }
      kickoffRef.current = true;
      const session = ++sessionRef.current;
      const targetMode = overrideMode ?? mode;

      dispatchUi({ type: "KICK_OFF_REQUESTED" });
      setShareFallbackOpen(false);
      setShareFallbackTextOverride(null);
      setReportSheetOpen(false);
      setReportPromptIndex(null);

      try {
        const created = await matchRepo.createMatch({
          mode: targetMode,
          theme,
          ...(targetMode === "casual" ? { topic: topicOverride ?? casualTopic } : {}),
          equippedSkinId: equippedSkin?.id ?? null,
          ...(targetMode === "daily"
            ? {
                clientDailyDateUtc:
                  dailyDateUtcRef.current ?? getUtcDateKey(Date.now()),
              }
            : {}),
          ...(targetMode === "casual" &&
          recentCasualPromptIdsRef.current &&
          recentCasualPromptIdsRef.current.length > 0
            ? { recentPromptIds: recentCasualPromptIdsRef.current }
            : {}),
        });

        if (sessionRef.current !== session) {
          return;
        }
        enterMatch(created);
      } catch (error) {
        if (sessionRef.current !== session) {
          return;
        }
        if (
          error instanceof DailyDateRolledError ||
          (error instanceof ApiRequestError &&
            error.status === 409 &&
            error.code === "DAILY_DATE_ROLLED")
        ) {
          const rolledDate =
            typeof error.details?.serverDailyDateUtc === "string"
              ? error.details.serverDailyDateUtc
              : getUtcDateKey(Date.now());
          dispatchUi({
            type: "START_FAILED",
            message: "A new Daily just started. Refreshing…",
          });
          onDailyDateRolledRef.current?.(rolledDate);
          onToastRef.current("A new Daily just started. Refreshing…");
          return;
        }

        const refusal = error instanceof ApiRequestError ? error : null;
        const existingMatchId = String(
          refusal?.details?.existingMatchId ?? refusal?.details?.matchId ?? ""
        );

        if (refusal?.code === "DAILY_IN_PROGRESS" && existingMatchId) {
          await resumeServerMatch(existingMatchId, "daily", session);
          return;
        }

        if (refusal?.code === "RANKED_IN_PROGRESS" && existingMatchId) {
          await resumeServerMatch(existingMatchId, "ranked", session);
          return;
        }

        if (refusal?.code === "RANKED_LIMIT_REACHED") {
          const message = `You've played all ${RANKED_RULES.matchesPerWeek} Ranked matches this week.`;
          dispatchUi({ type: "START_FAILED", message });
          onRankedChangedRef.current?.();
          onToastRef.current(message);
          return;
        }

        if (refusal?.code === "RANKED_ACCOUNT_NEEDED") {
          const message = "Sign in to play Ranked.";
          dispatchUi({ type: "START_FAILED", message });
          onRankedChangedRef.current?.();
          onToastRef.current(message);
          return;
        }

        if (refusal?.code === "DAILY_ALREADY_PLAYED") {
          dispatchUi({
            type: "START_FAILED",
            message: "You've already played today's Daily.",
          });
          onDailyAlreadyPlayedRef.current?.({
            existingMatchId,
            summary: refusal.details?.summary as MatchSummary | undefined,
            completedHere: false,
          });
          onToastRef.current("You've already played today's Daily.");
          return;
        }

        dispatchUi({
          type: "START_FAILED",
          message: "Couldn't start the match. Try again.",
        });
        onToastRef.current("Couldn't start the match. Try again.");
      } finally {
        if (sessionRef.current === session) {
          kickoffRef.current = false;
        }
      }
    },
    [mode, casualTopic, theme, equippedSkin, matchRepo, enterMatch, resumeServerMatch]
  );

  // 7. Submit answer with retry backoff
  const executeSubmission = useCallback(
    async (rawText: string, promptIndex: number) => {
      const currentEngine = engineRef.current;
      const prompt = currentEngine.prompts[promptIndex];
      if (!prompt || !currentEngine.matchId) {
        submittingRef.current = false;
        return;
      }

      const session = sessionRef.current;
      setCheckingSlow(false);
      const slowTimer = window.setTimeout(() => {
        if (sessionRef.current === session) {
          setCheckingSlow(true);
        }
      }, MATCH_UI_TIMING.checkingLabelDelayMs);

      const retryDelays = [300, 900];
      let attempt = 0;

      try {
        while (sessionRef.current === session) {
          try {
            const evaluated = await triviaRepo.evaluateAnswer({
              matchId: currentEngine.matchId,
              mode: currentEngine.mode,
              promptId: prompt.id,
              promptIndex,
              rawInput: rawText,
              submittedAtMs: Date.now(),
              equippedSkinId: currentEngine.equippedSkin?.id ?? null,
              usedHint: currentEngine.activeHint?.promptId === prompt.id,
            });

            if (sessionRef.current !== session) {
              return;
            }
            setCheckingSlow(false);
            // Local submissions can normalize to an empty answer without timing out.
            const evaluation = !hasServerTiming && evaluated.timedOut
              ? { ...evaluated, timedOut: false }
              : evaluated;

            dispatchEngine({
              type: "SUBMIT_ANSWER",
              evaluation,
              nowMs: Date.now(),
              serverAuthoritative: hasServerTiming,
            });
            dispatchUi({
              type: "ANSWER_SUBMITTED",
              promptIndex,
              isCorrect: evaluation.isCorrect,
            });

            void matchRepo
              .recordAnswerResult(currentEngine.matchId, evaluation)
              .catch(() => {});

            return;
          } catch (error) {
            if (sessionRef.current !== session) {
              return;
            }
            if (isMatchGone(error)) {
              setCheckingSlow(false);
              leaveDeadMatchRef.current();
              return;
            }
            if (
              (currentEngine.mode === "daily" ||
                currentEngine.mode === "ranked") &&
              isOutOfStep(error)
            ) {
              setCheckingSlow(false);
              resyncMatchRef.current();
              return;
            }
            const nextDelay = isRefused(error) ? undefined : retryDelays[attempt];
            if (nextDelay === undefined) {
              setCheckingSlow(false);
              dispatchUi({
                type: "SUBMIT_FAILED",
                message: "Couldn't reach the referee. Retry",
              });
              return;
            }
            attempt += 1;
            dispatchUi({
              type: "SUBMIT_RETRYING",
              attempt,
              message: "Connection lost — retrying…",
            });
            await new Promise((resolve) => window.setTimeout(resolve, nextDelay));
          }
        }
      } finally {
        window.clearTimeout(slowTimer);
        if (sessionRef.current === session) {
          submittingRef.current = false;
        }
      }
    },
    [hasServerTiming, triviaRepo, matchRepo]
  );

  const submitRawAnswer = useCallback(
    (rawText: string) => {
      const trimmed = rawText.trim();
      const currentUi = uiRef.current;
      if (
        trimmed.length === 0 ||
        submittingRef.current ||
        currentUi.beat !== "answering_typing"
      ) {
        return;
      }

      if (normalizeFootballText(trimmed).length === 0) {
        // Only punctuation or emoji. The server would book it as "no answer".
        onToastRef.current("Type a name first.");
        return;
      }

      const promptIndex = currentUi.promptIndex;
      const remaining =
        answerDeadlineRef.current !== null
          ? Math.max(0, answerDeadlineRef.current - getPerfNow())
          : 0;
      if (answerDeadlineRef.current !== null && remaining === 0) {
        // The clock shows 0 but its timer has not run yet (busy or sleeping device).
        triggerTimeout(promptIndex);
        return;
      }

      submittingRef.current = true;
      onSoundEventRef.current?.({ type: "lock_in" });
      setFrozenMsLeft(remaining);
      setInputValue(trimmed);
      setRawInputs((prev) => {
        const next = [...prev];
        next[promptIndex] = trimmed;
        return next;
      });

      dispatchUi({
        type: "LOCK_IN_STARTED",
        promptIndex,
        rawInput: trimmed,
      });

      void executeSubmission(trimmed, promptIndex);
    },
    [executeSubmission, triggerTimeout]
  );

  const submitSuggestion = useCallback(
    (suggestion: AutocompleteSuggestion) => {
      if (
        !submittingRef.current &&
        uiRef.current.beat === "answering_typing"
      ) {
        onSoundEventRef.current?.({ type: "answer_selected" });
      }
      // The server must check the selected label against this answer row.
      submitRawAnswer(suggestion.matchedAlias ?? suggestion.entity.canonicalName);
    },
    [submitRawAnswer]
  );

  const retrySubmit = useCallback(() => {
    const currentUi = uiRef.current;
    if (
      submittingRef.current ||
      currentUi.beat !== "answering_submitting" ||
      !currentUi.submitFailedFinal ||
      !currentUi.pendingSubmissionText
    ) {
      return;
    }
    submittingRef.current = true;
    dispatchUi({ type: "SUBMIT_RETRY_MANUAL" });
    void executeSubmission(
      currentUi.pendingSubmissionText,
      currentUi.promptIndex
    );
  }, [executeSubmission]);

  // 8. Casual-only Hint
  const requestHint = useCallback(async () => {
    const currentEngine = engineRef.current;
    const currentUi = uiRef.current;
    const prompt = currentEngine.prompts[currentEngine.currentPromptIndex];
    if (
      currentUi.beat !== "answering_typing" ||
      currentUi.hintLoading ||
      !prompt ||
      !prompt.hintMetadataAvailable ||
      !currentEngine.matchId ||
      !hasAvailableMatchHint(
        currentEngine.mode,
        currentEngine.equippedSkin,
        currentEngine.hintUsed
      )
    ) {
      return;
    }

    const session = sessionRef.current;
    const isCurrentPrompt = () =>
      sessionRef.current === session &&
      engineRef.current.currentPromptIndex === currentEngine.currentPromptIndex;
    dispatchUi({ type: "SET_HINT_LOADING", loading: true });
    try {
      const hint = await triviaRepo.requestHint(currentEngine.matchId, prompt.id);
      if (sessionRef.current !== session) {
        return;
      }
      if (!hint) {
        // Spent earlier, by a request whose answer got lost.
        dispatchEngine({ type: "HINT_SPENT" });
        if (isCurrentPrompt()) onToastRef.current("Hint unavailable for this question.");
        return;
      }
      // Show it first: once it is spent, the engine shows no other hint.
      if (isCurrentPrompt()) dispatchEngine({ type: "USE_HINT", hintText: hint.text });
      dispatchEngine({ type: "HINT_SPENT" });
    } catch {
      if (isCurrentPrompt() && uiRef.current.beat === "answering_typing") {
        onToastRef.current("Hint unavailable for this question.");
      }
    } finally {
      if (isCurrentPrompt()) {
        dispatchUi({ type: "SET_HINT_LOADING", loading: false });
      }
    }
  }, [triviaRepo]);

  // 9. Match menu & quit
  const openMenu = useCallback(() => {
    dispatchUi({ type: "SET_MENU_OPEN", open: true, nowPerfMs: getPerfNow() });
  }, []);

  const closeMenu = useCallback(() => {
    dispatchUi({ type: "SET_MENU_OPEN", open: false, nowPerfMs: getPerfNow() });
  }, []);

  const quitToLobby = useCallback(() => {
    const activeEngine = engineRef.current;
    const activeUi = uiRef.current;
    const shouldForfeitDaily =
      activeEngine.mode === "daily" &&
      activeEngine.matchId !== null &&
      isMatchUiInActiveMatch(activeUi.beat);
    const shouldForfeitRanked =
      activeEngine.mode === "ranked" &&
      activeEngine.matchId !== null &&
      isMatchUiInActiveMatch(activeUi.beat);
    const leftCasualWithAnswers =
      activeEngine.mode === "casual" &&
      activeEngine.results.length > 0 &&
      isMatchUiInActiveMatch(activeUi.beat);

    leaveMatch();

    if (shouldForfeitDaily && activeEngine.matchId) {
      const forfeitMatchId = activeEngine.matchId;
      const promptIds = activeEngine.prompts.map((p) => p.id);
      const fallbackSummary = buildForfeitedDailySummary(activeEngine);
      void matchRepo
        .completeMatch(forfeitMatchId, { forfeit: true })
        .then((summary) => {
          onMatchCompletedRef.current?.(summary, promptIds);
        })
        .catch(() => {
          onMatchCompletedRef.current?.(fallbackSummary, promptIds);
        });
    } else if (shouldForfeitRanked && activeEngine.matchId) {
      const forfeitMatchId = activeEngine.matchId;
      const promptIds = activeEngine.prompts.map((p) => p.id);
      const options = { forfeit: true, resumes: resumesRef.current };
      const token = Symbol(forfeitMatchId);
      unfinishedRef.current.set(forfeitMatchId, token);
      void matchRepo
        .completeMatch(forfeitMatchId, options)
        .then((summary) => {
          onMatchCompletedRef.current?.(summary, promptIds);
        })
        .catch((error: unknown) => {
          // The player went back in while this was on its way.
          if (unfinishedRef.current.get(forfeitMatchId) !== token) return;
          onRankedChangedRef.current?.();
          if (isRefused(error)) return;
          finishRankedLater(forfeitMatchId, promptIds, options);
          onToastRef.current("No connection. Your Ranked match ends as soon as the server answers.");
        });
    } else if (leftCasualWithAnswers && activeEngine.matchId) {
      // The server pays the points of the answered prompts. Without a connection only those few coins are lost.
      void matchRepo
        .completeMatch(activeEngine.matchId, { forfeit: true })
        .then((summary) => {
          if (summary.shoozCoinsEarned > 0) onCoinsPaidRef.current?.();
        })
        .catch(() => {});
    }
  }, [leaveMatch, matchRepo, finishRankedLater]);

  useEffect(() => {
    leaveDeadMatchRef.current = () => {
      const wasDaily = engineRef.current.mode === "daily";
      // For Daily this also reads the finished result back from the server.
      quitToLobby();
      onToastRef.current(
        wasDaily ? "You've already played today's Daily." : "This match is over. Start a new one."
      );
    };
  }, [quitToLobby]);

  const switchModeFromSummary = useCallback(() => {
    quitToLobby();
  }, [quitToLobby]);

  const [pickedReplay, setPickedReplay] = useState<{
    readonly matchId: string | null;
    readonly topic: QuestionTopic;
  } | null>(null);
  const replayTopic =
    pickedReplay && pickedReplay.matchId === engine.matchId
      ? pickedReplay.topic
      : engine.summary?.topic ?? engine.topic ?? DEFAULT_QUESTION_TOPIC;

  const selectReplayTopic = useCallback((topic: QuestionTopic) => {
    setPickedReplay({ matchId: engineRef.current.matchId, topic });
    onSelectTopicRef.current?.(topic);
  }, []);

  const playAgainFromSummary = useCallback(() => {
    const currentMode = engineRef.current.mode;
    if (currentMode === "daily") {
      onSelectModeRef.current("casual");
      // Not picked by the player, so it is the usual mix and the saved topic stays as it is.
      void startMatch("casual", DEFAULT_QUESTION_TOPIC);
      return;
    }
    void startMatch(currentMode, replayTopic);
  }, [startMatch, replayTopic]);

  // 10. Share & Report
  const summaryShareText = useMemo(() => {
    if (engine.summary) {
      return formatMatchShareTextWithDailyNumber(engine.summary);
    }
    return engine.shareText ?? "";
  }, [engine.summary, engine.shareText]);

  const shareText = shareFallbackTextOverride ?? summaryShareText;

  const shareCustomText = useCallback(async (text: string) => {
    if (!text) {
      return;
    }

    if (
      typeof navigator !== "undefined" &&
      typeof navigator.share === "function" &&
      isCoarsePointer()
    ) {
      try {
        await navigator.share({ text });
        return;
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") {
          return;
        }
      }
    }

    if (
      typeof navigator !== "undefined" &&
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === "function"
    ) {
      try {
        await navigator.clipboard.writeText(text);
        onToastRef.current("Result copied");
        return;
      } catch {
        // Fall through to fallback sheet
      }
    }

    setShareFallbackTextOverride(text);
    setShareFallbackOpen(true);
  }, []);

  const shareResult = useCallback(async () => {
    await shareCustomText(summaryShareText);
  }, [shareCustomText, summaryShareText]);

  const closeShareFallback = useCallback(() => {
    setShareFallbackOpen(false);
    setShareFallbackTextOverride(null);
  }, []);

  const openReportSheet = useCallback((promptIndex: number | null) => {
    setReportPromptIndex(promptIndex);
    setReportSheetOpen(true);
  }, []);

  const closeReportSheet = useCallback(() => {
    setReportSheetOpen(false);
  }, []);

  const submitMissingAnswerReport = useCallback(
    async (input: { promptId: string; answer: string; note: string }) => {
      const matchId = engineRef.current.matchId ?? "unknown-match";
      await triviaRepo.reportMissingAnswer({
        matchId,
        promptId: input.promptId,
        answer: input.answer,
        note: input.note,
      });
      setReportSheetOpen(false);
      onToastRef.current("Thanks — report saved");
    },
    [triviaRepo]
  );

  // Guard skin bonus integrity in summary view as well
  const safeEngine = useMemo<MatchEngineState>(
    () => ({
      ...engine,
      skinBonusActive: isSkinBonusActive(engine.mode),
    }),
    [engine]
  );

  return useMemo<MatchFlowController>(
    () => ({
      engine: safeEngine,
      ui,
      isInMatch,
      currentPrompt,
      shots,
      hudShots,
      hudBaseScore,
      hudSkinBonusScore,
      inputValue,
      setInputValue,
      rawInputs,
      suggestions,
      answerSubstate,
      previewDeadlinePerfMs,
      answerDeadlinePerfMs,
      frozenMsLeft,
      checkingSlow,
      hintVisible,
      extraTimeSeconds,
      announcement,
      rareExamples,
      shareFallbackOpen,
      shareText,
      reportSheetOpen,
      reportPromptIndex,
      startMatch,
      resumeRanked,
      submitRawAnswer,
      submitSuggestion,
      retrySubmit,
      requestHint,
      advancePrompt,
      openMenu,
      closeMenu,
      quitToLobby,
      switchModeFromSummary,
      playAgainFromSummary,
      replayTopic,
      selectReplayTopic,
      shareResult,
      shareCustomText,
      closeShareFallback,
      openReportSheet,
      closeReportSheet,
      submitMissingAnswerReport,
      handleStageAnimationEvent,
      handleStageContact,
    }),
    [
      safeEngine,
      ui,
      isInMatch,
      currentPrompt,
      shots,
      hudShots,
      hudBaseScore,
      hudSkinBonusScore,
      inputValue,
      rawInputs,
      suggestions,
      answerSubstate,
      previewDeadlinePerfMs,
      answerDeadlinePerfMs,
      frozenMsLeft,
      checkingSlow,
      hintVisible,
      extraTimeSeconds,
      announcement,
      rareExamples,
      shareFallbackOpen,
      shareText,
      reportSheetOpen,
      reportPromptIndex,
      startMatch,
      resumeRanked,
      submitRawAnswer,
      submitSuggestion,
      retrySubmit,
      requestHint,
      advancePrompt,
      openMenu,
      closeMenu,
      quitToLobby,
      switchModeFromSummary,
      playAgainFromSummary,
      replayTopic,
      selectReplayTopic,
      shareResult,
      shareCustomText,
      closeShareFallback,
      openReportSheet,
      closeReportSheet,
      submitMissingAnswerReport,
      handleStageAnimationEvent,
      handleStageContact,
    ]
  );
}
