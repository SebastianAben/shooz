"use client";

import { Share2 } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  DEFAULT_QUESTION_TOPIC,
  GAME_MODES,
  type GameMode,
  type QuestionTopic,
} from "@/contracts/game";
import type { RankedStatus } from "@/contracts/ranked";
import type { DailyEntry } from "@/contracts/repositories";
import {
  resolveEffectiveSkinBonuses,
  type SkinDefinition,
} from "@/contracts/skins";
import { ShoozIcon } from "@/components/shell/ShoozIcon";
import { ModeCard, type DailyStreakDisplay } from "./ModeCard";
import { TopicTriggerButton } from "./TopicPickerSheet";

export interface PlayLobbyProps {
  readonly selectedMode: GameMode;
  readonly onSelectMode: (mode: GameMode) => void;
  /** What a match from the Casual card asks about. */
  readonly selectedTopic?: QuestionTopic;
  readonly onSelectTopic?: (topic: QuestionTopic) => void;
  readonly equippedSkin: SkinDefinition | null;
  readonly shoozCoins?: number;
  readonly dailyDateUtc?: string;
  readonly dailyNumber?: number;
  readonly dailyResetAtIso: string;
  readonly dailyMsUntilReset?: number | null;
  readonly dailyNow?: () => number;
  readonly dailyClockOffsetMs?: number;
  readonly dailyCompletedEntry?: DailyEntry | null;
  readonly dailyInProgress?: boolean;
  readonly dailyStreak?: DailyStreakDisplay;
  readonly dailyNotice?: string | null;
  readonly rankedStatus?: RankedStatus | null;
  /** Opens the login, or the account questions that are still open. */
  readonly onRankedSignIn?: () => void;
  readonly isStarting: boolean;
  readonly onKickOff: () => void;
  readonly onPlayCasualFromDaily?: () => void;
  readonly onShareDailyResult?: () => void;
  readonly isPracticeBuild: boolean;
  readonly selectedModeCardRef?: React.Ref<HTMLButtonElement>;
}

export function PlayLobby({
  selectedMode,
  onSelectMode,
  selectedTopic = DEFAULT_QUESTION_TOPIC,
  onSelectTopic,
  equippedSkin,
  shoozCoins,
  dailyDateUtc,
  dailyNumber,
  dailyResetAtIso,
  dailyMsUntilReset,
  dailyNow,
  dailyClockOffsetMs,
  dailyCompletedEntry,
  dailyInProgress = false,
  dailyStreak,
  dailyNotice,
  rankedStatus,
  onRankedSignIn,
  isStarting,
  onKickOff,
  onPlayCasualFromDaily,
  onShareDailyResult,
  isPracticeBuild,
  selectedModeCardRef,
}: PlayLobbyProps) {
  const [showWarmingUp, setShowWarmingUp] = useState(false);
  const cardRefs = useRef<Record<GameMode, HTMLButtonElement | null>>({
    daily: null,
    casual: null,
    ranked: null,
  });

  useEffect(() => {
    if (!isStarting) {
      const reset = window.setTimeout(() => setShowWarmingUp(false), 0);
      return () => window.clearTimeout(reset);
    }
    const timer = window.setTimeout(() => setShowWarmingUp(true), 300);
    return () => window.clearTimeout(timer);
  }, [isStarting]);

  const casualPerks = resolveEffectiveSkinBonuses("casual", equippedSkin);

  const handleRadioGroupKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const idx = GAME_MODES.indexOf(selectedMode);
    if (idx < 0) {
      return;
    }
    let nextIdx: number | null = null;
    if (event.key === "ArrowDown" || event.key === "ArrowRight") {
      nextIdx = (idx + 1) % GAME_MODES.length;
    } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
      nextIdx = (idx - 1 + GAME_MODES.length) % GAME_MODES.length;
    }
    if (nextIdx !== null) {
      event.preventDefault();
      const nextMode = GAME_MODES[nextIdx]!;
      onSelectMode(nextMode);
      cardRefs.current[nextMode]?.focus();
    }
  };

  const selectedTitleId = `shooz-mode-title-${selectedMode}`;
  const isSelectedDailyComplete =
    selectedMode === "daily" && dailyCompletedEntry != null;

  const rankedClosed = selectedMode === "ranked" && rankedStatus?.open === false;
  const rankedNeedsSignIn = rankedClosed && rankedStatus.reason !== "accounts_off";
  const rankedUsedUp =
    selectedMode === "ranked" &&
    rankedStatus?.open === true &&
    rankedStatus.openMatchId === null &&
    rankedStatus.matchesLeft === 0;
  // Nothing to play here this week, or on this server: Casual is one tap away.
  const playsCasualInstead = isSelectedDailyComplete || rankedUsedUp || (rankedClosed && !rankedNeedsSignIn);

  const primaryCtaLabel =
    selectedMode === "daily"
      ? isSelectedDailyComplete
        ? "Play Casual"
        : dailyInProgress
          ? "Resume Daily"
          : "Play Daily"
      : selectedMode === "casual" || playsCasualInstead
        ? "Play Casual"
        : rankedNeedsSignIn
          ? "Sign in to play Ranked"
          : rankedStatus?.open && rankedStatus.openMatchId !== null
            ? "Resume Ranked"
            : "Play Ranked";

  const handlePrimaryClick = () => {
    if (rankedNeedsSignIn) {
      onRankedSignIn?.();
      return;
    }
    if (playsCasualInstead) {
      if (onPlayCasualFromDaily) {
        onPlayCasualFromDaily();
      } else {
        onSelectMode("casual");
        onKickOff();
      }
      return;
    }
    onKickOff();
  };

  const sharesRow = isSelectedDailyComplete || selectedMode === "casual";
  const kickOffButton = (
    <button
      type="button"
      disabled={isStarting}
      aria-describedby={selectedTitleId}
      onClick={handlePrimaryClick}
      data-sfx="none"
      data-testid="kick-off-button"
      className="btn btn-primary h-[52px] w-full lg:h-12"
    >
      <span className={`btn-face ${sharesRow ? "px-2 text-sm sm:text-base" : "px-4 text-base"}`}>
        {showWarmingUp ? (
          <>
            <ShoozIcon className="h-3.5 w-3.5 animate-spin" />
            <span>Warming up…</span>
          </>
        ) : (
          <span>{primaryCtaLabel}</span>
        )}
      </span>
    </button>
  );

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold text-fg-secondary">
          Choose a mode
        </h2>
      </div>

      {dailyNotice ? (
        <div
          role="status"
          data-testid="daily-rollover-notice"
          className="rounded-control border border-gold bg-raised px-3 py-2 text-xs font-semibold text-gold"
        >
          {dailyNotice}
        </div>
      ) : null}

      <div
        role="radiogroup"
        aria-label="Game mode"
        onKeyDown={handleRadioGroupKeyDown}
        className="flex flex-col gap-2"
      >
        {GAME_MODES.map((m) => (
          <ModeCard
            key={m}
            mode={m}
            selected={selectedMode === m}
            onSelect={() => onSelectMode(m)}
            casualPerks={casualPerks}
            hasEquippedSkin={equippedSkin !== null}
            equippedSkin={m === "casual" ? equippedSkin : undefined}
            shoozCoins={m === "casual" ? shoozCoins : undefined}
            dailyDateUtc={m === "daily" ? dailyDateUtc : undefined}
            dailyNumber={m === "daily" ? dailyNumber : undefined}
            dailyResetAtIso={m === "daily" ? dailyResetAtIso : undefined}
            dailyMsUntilReset={m === "daily" ? dailyMsUntilReset : undefined}
            dailyNow={m === "daily" ? dailyNow : undefined}
            dailyClockOffsetMs={m === "daily" ? dailyClockOffsetMs : undefined}
            dailyCompletedEntry={m === "daily" ? dailyCompletedEntry : undefined}
            dailyInProgress={m === "daily" && dailyInProgress}
            dailyStreak={m === "daily" ? dailyStreak : undefined}
            rankedStatus={m === "ranked" ? rankedStatus : undefined}
            titleId={`shooz-mode-title-${m}`}
            buttonRef={(el) => {
              cardRefs.current[m] = el;
              if (selectedMode === m && selectedModeCardRef) {
                if (typeof selectedModeCardRef === "function") {
                  selectedModeCardRef(el);
                } else {
                  (
                    selectedModeCardRef as React.MutableRefObject<HTMLButtonElement | null>
                  ).current = el;
                }
              }
            }}
          />
        ))}
      </div>

      {isPracticeBuild ? (
        <p className="text-xs text-fg-muted">
          Practice build: questions are sample data and scores stay on this device.
        </p>
      ) : null}

      {/* Sticky Mode-Aware CTA bar */}
      <div className="sticky -bottom-3 z-10 -mx-3 -mb-3 mt-1 border-t border-line bg-surface px-3 pt-2 pb-3">
        {selectedMode === "casual" && casualPerks.length > 0 ? (
          <p data-testid="lobby-casual-perks" className="-mx-2 mb-1.5 text-center text-xs font-semibold text-emerald [text-wrap:balance] lg:hidden [@media(max-height:599px)]:hidden">
            {casualPerks.map((perk) => perk.description).join(" · ")}
          </p>
        ) : null}
        {isSelectedDailyComplete ? (
          <div className="grid grid-cols-2 gap-2">
            {kickOffButton}
            <button
              type="button"
              onClick={onShareDailyResult}
              data-testid="lobby-share-daily-button"
              className="btn btn-secondary h-[52px] w-full lg:h-12"
            >
              <span className="btn-face px-3 text-sm sm:text-base">
                <Share2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>Share result</span>
              </span>
            </button>
          </div>
        ) : selectedMode === "casual" ? (
          <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)] gap-2">
            <TopicTriggerButton
              topic={selectedTopic}
              onSelectTopic={(topic) => onSelectTopic?.(topic)}
              disabled={isStarting}
              testId="lobby-topic-button"
            />
            {kickOffButton}
          </div>
        ) : (
          kickOffButton
        )}
      </div>
    </div>
  );
}
