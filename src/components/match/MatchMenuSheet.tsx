"use client";

import { ListChecks, Music2, Snowflake, Volume2, VolumeX } from "lucide-react";
import { useCallback, useState } from "react";
import {
  DEFAULT_QUESTION_TOPIC,
  QUESTION_TOPIC_METADATA,
  type GameMode,
  type QuestionTopic,
  type ThemeId,
} from "@/contracts/game";
import { ShoozIcon } from "@/components/shell/ShoozIcon";
import { Sheet } from "@/components/ui/Sheet";
import type { MotionPreference } from "@/ui/theme";

export interface MatchMenuSheetProps {
  readonly open: boolean;
  readonly mode?: GameMode;
  readonly topic?: QuestionTopic;
  readonly shoozCoins?: number;
  readonly clockRunning: boolean;
  readonly theme: ThemeId;
  readonly isMuted: boolean;
  /** The winter tune; null when there is none to hear. */
  readonly musicOn?: boolean | null;
  readonly motionPref: MotionPreference;
  readonly onToggleTheme: () => void;
  readonly onToggleSound: () => void;
  readonly onToggleMusic?: () => void;
  readonly onSelectMotion: (pref: MotionPreference) => void;
  readonly onClose: () => void;
  readonly onQuitConfirmed: () => void;
}

const QUIT_TEXT: Readonly<Record<GameMode, { readonly title: string; readonly warning: string; readonly button: string }>> = {
  daily: {
    title: "Quit today's Daily?",
    warning: "Your Daily ends here and unanswered questions count as misses. You can't replay it today.",
    button: "Quit Daily",
  },
  casual: { title: "Quit this match?", warning: "This match won't be saved.", button: "Quit match" },
  ranked: {
    title: "Quit this Ranked match?",
    warning: "It still counts as one of your matches this week. Unanswered questions score 0, and your rating changes.",
    button: "Quit Ranked match",
  },
};

const MOTION_OPTIONS: readonly {
  readonly id: MotionPreference;
  readonly label: string;
}[] = [
  { id: "system", label: "System" },
  { id: "reduce", label: "On" },
  { id: "full", label: "Off" },
];

export function MatchMenuSheet({
  open,
  mode = "casual",
  topic = DEFAULT_QUESTION_TOPIC,
  clockRunning,
  shoozCoins,
  theme,
  isMuted,
  musicOn = null,
  motionPref,
  onToggleTheme,
  onToggleSound,
  onToggleMusic,
  onSelectMotion,
  onClose,
  onQuitConfirmed,
}: MatchMenuSheetProps) {
  const [confirmingQuit, setConfirmingQuit] = useState(false);
  const quit = QUIT_TEXT[mode];

  const handleClose = useCallback(() => {
    setConfirmingQuit(false);
    onClose();
  }, [onClose]);

  return (
    <Sheet
      open={open}
      title={
        confirmingQuit
          ? quit.title
          : "Match menu"
      }
      subtitle={
        confirmingQuit
          ? quit.warning
          : clockRunning
            ? "The clock keeps running while this is open."
            : "Paused between questions."
      }
      onClose={handleClose}
    >
      {confirmingQuit ? (
        <div className="space-y-3">
          <button
            type="button"
            onClick={() => setConfirmingQuit(false)}
            className="btn btn-primary h-12 w-full"
          >
            <span className="btn-face px-4 text-base">Keep playing</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setConfirmingQuit(false);
              onQuitConfirmed();
            }}
            data-testid="confirm-quit-button"
            className="btn btn-secondary h-12 w-full"
          >
            <span className="btn-face px-4 text-base text-danger">
              {quit.button}
            </span>
          </button>
        </div>
      ) : (
        <div className="space-y-4">
          {shoozCoins !== undefined ? (
            <div className="flex items-center justify-between gap-3 rounded-control border border-line bg-raised px-3 py-2.5 min-[420px]:hidden">
              <span className="flex items-center gap-2 text-sm font-semibold text-fg">
                <ShoozIcon className="h-4 w-4" /> Shooz Coins
              </span>
              <span className="tabular font-display text-display-1 text-coin">
                {shoozCoins.toLocaleString("en-US")}
              </span>
            </div>
          ) : null}

          {mode === "casual" ? (
            <div
              data-testid="menu-topic-row"
              className="flex items-center justify-between gap-3 rounded-control border border-line bg-raised px-3 py-2.5"
            >
              <span className="flex items-center gap-2 text-sm font-semibold text-fg">
                <ListChecks className="h-4 w-4 text-emerald" aria-hidden="true" />
                <span>Topic</span>
              </span>
              <span className="text-sm font-semibold text-fg-secondary">
                {QUESTION_TOPIC_METADATA[topic].label}
              </span>
            </div>
          ) : null}

          {/* Sound Toggle */}
          <div className="flex items-center justify-between gap-3 rounded-control border border-line bg-raised px-3 py-2.5">
            <div className="flex items-center gap-2 text-sm font-semibold text-fg">
              {isMuted ? (
                <VolumeX className="h-4 w-4 text-danger" aria-hidden="true" />
              ) : (
                <Volume2 className="h-4 w-4 text-emerald" aria-hidden="true" />
              )}
              <span>Sound</span>
            </div>
            <button
              type="button"
              role="switch"
              aria-label="Sound"
              aria-checked={!isMuted}
              onClick={onToggleSound}
              data-sfx="none"
              data-testid="menu-sound-toggle"
              className="tactile-press notch-chip inline-flex h-11 min-w-16 items-center justify-center border border-line-strong bg-surface px-3 text-xs font-semibold text-fg"
            >
              {isMuted ? "Off" : "On"}
            </button>
          </div>

          {musicOn !== null ? (
            <div className="flex items-center justify-between gap-3 rounded-control border border-line bg-raised px-3 py-2.5">
              <div className="flex items-center gap-2 text-sm font-semibold text-fg">
                <Music2 className="h-4 w-4 text-emerald" aria-hidden="true" />
                <span>Winter music</span>
              </div>
              <button
                type="button"
                role="switch"
                aria-label="Winter music"
                aria-checked={musicOn}
                onClick={onToggleMusic}
                data-sfx="none"
                data-testid="menu-music-toggle"
                className="tactile-press notch-chip inline-flex h-11 min-w-16 items-center justify-center border border-line-strong bg-surface px-3 text-xs font-semibold text-fg"
              >
                {musicOn ? "On" : "Off"}
              </button>
            </div>
          ) : null}

          {/* Winter Shooz Theme Toggle */}
          <div className="flex items-center justify-between gap-3 rounded-control border border-line bg-raised px-3 py-2.5">
            <div className="flex items-center gap-2 text-sm font-semibold text-fg">
              <Snowflake className="h-4 w-4 text-frost" aria-hidden="true" />
              <span>Winter Shooz theme</span>
            </div>
            <button
              type="button"
              role="switch"
              aria-label="Winter Shooz theme"
              aria-checked={theme === "christmas"}
              onClick={onToggleTheme}
              className="tactile-press notch-chip inline-flex h-11 min-w-16 items-center justify-center border border-line-strong bg-surface px-3 text-xs font-semibold text-fg"
            >
              {theme === "christmas" ? "On" : "Off"}
            </button>
          </div>

          {/* Reduce motion segmented control */}
          <div className="space-y-2 rounded-control border border-line bg-raised p-3">
            <span className="text-sm font-semibold text-fg">Reduce motion</span>
            <div
              role="radiogroup"
              aria-label="Reduce motion"
              className="grid grid-cols-3 gap-1.5"
            >
              {MOTION_OPTIONS.map((opt) => {
                const active = motionPref === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => onSelectMotion(opt.id)}
                    className={`tactile-press notch-chip h-11 border text-xs font-semibold ${
                      active
                        ? "border-gold bg-overlay text-gold"
                        : "border-line-strong bg-surface text-fg-secondary hover:text-fg"
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Primary & Quit actions */}
          <div className="space-y-2 pt-1">
            <button
              type="button"
              onClick={handleClose}
              className="btn btn-primary h-12 w-full"
            >
              <span className="btn-face px-4 text-base">Back to match</span>
            </button>
            <button
              type="button"
              onClick={() => setConfirmingQuit(true)}
              className="btn btn-secondary h-12 w-full"
            >
              <span className="btn-face px-4 text-base text-danger">
                Quit match
              </span>
            </button>
          </div>
        </div>
      )}
    </Sheet>
  );
}
