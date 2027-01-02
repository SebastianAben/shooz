"use client";

import {
  Check,
  ChevronDown,
  ClipboardList,
  Globe,
  Shield,
  Shuffle,
  Users,
  type LucideIcon,
} from "lucide-react";
import { useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import {
  QUESTION_TOPICS,
  QUESTION_TOPIC_METADATA,
  type QuestionTopic,
} from "@/contracts/game";
import { Sheet } from "@/components/ui/Sheet";
import { tintedChipBackground } from "@/ui/tokens";

const TOPIC_ICONS: Readonly<Record<QuestionTopic, LucideIcon>> = {
  general: Shuffle,
  club: Shield,
  national_team: Globe,
  player: Users,
  manager: ClipboardList,
};

const ARROW_STEPS: Readonly<Record<string, 1 | -1>> = {
  ArrowDown: 1,
  ArrowRight: 1,
  ArrowUp: -1,
  ArrowLeft: -1,
};

export interface TopicPickerSheetProps {
  readonly open: boolean;
  readonly selectedTopic: QuestionTopic;
  readonly onSelectTopic: (topic: QuestionTopic) => void;
  readonly onClose: () => void;
}

export function TopicPickerSheet({
  open,
  selectedTopic,
  onSelectTopic,
  onClose,
}: TopicPickerSheetProps) {
  const activeRowRef = useRef<HTMLButtonElement | null>(null);

  return (
    <Sheet
      open={open}
      title="Choose a topic"
      subtitle="Casual only. Daily and Ranked stay mixed."
      onClose={onClose}
      initialFocusRef={activeRowRef}
    >
      {/* Mounted by the sheet on every opening, so the draft always starts at the saved topic. */}
      <TopicOptions
        selectedTopic={selectedTopic}
        activeRowRef={activeRowRef}
        onConfirm={(topic) => {
          onSelectTopic(topic);
          onClose();
        }}
      />
    </Sheet>
  );
}

function TopicOptions({
  selectedTopic,
  activeRowRef,
  onConfirm,
}: {
  readonly selectedTopic: QuestionTopic;
  readonly activeRowRef: RefObject<HTMLButtonElement | null>;
  readonly onConfirm: (topic: QuestionTopic) => void;
}) {
  const [draftTopic, setDraftTopic] = useState(selectedTopic);

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      // A key still held down from opening the sheet must not confirm it.
      if (!event.repeat) onConfirm(draftTopic);
      return;
    }
    const step = ARROW_STEPS[event.key];
    if (step === undefined) return;
    event.preventDefault();
    const count = QUESTION_TOPICS.length;
    const nextIndex = (QUESTION_TOPICS.indexOf(draftTopic) + step + count) % count;
    setDraftTopic(QUESTION_TOPICS[nextIndex]!);
    event.currentTarget
      .querySelectorAll<HTMLButtonElement>('[role="radio"]')
      [nextIndex]?.focus();
  };

  return (
    <div
      role="radiogroup"
      aria-label="Casual question topic"
      onKeyDown={handleKeyDown}
      className="grid grid-cols-1 gap-2 [@media(max-height:500px)]:grid-cols-2"
    >
      {QUESTION_TOPICS.map((topic) => {
        const { label, description } = QUESTION_TOPIC_METADATA[topic];
        const Icon = TOPIC_ICONS[topic];
        const active = topic === draftTopic;
        return (
          <button
            key={topic}
            ref={active ? activeRowRef : undefined}
            type="button"
            role="radio"
            aria-checked={active}
            tabIndex={active ? 0 : -1}
            onClick={() => onConfirm(topic)}
            data-sfx="tap"
            data-testid={`topic-option-${topic}`}
            className={`tactile-press notch-chip flex min-h-12 w-full items-center gap-2.5 border px-3 py-1.5 text-left ${
              active
                ? "border-emerald"
                : "border-line-strong bg-raised hover:bg-overlay"
            }`}
            style={{
              // The notch would cut off a focus ring around the row.
              outlineOffset: "-4px",
              backgroundColor: active ? tintedChipBackground("var(--shooz-emerald)") : undefined,
            }}
          >
            <span
              aria-hidden="true"
              className={`h-2 w-2 shrink-0 border ${
                active ? "border-emerald bg-emerald" : "border-line-strong"
              }`}
            />
            <Icon
              className={`h-4 w-4 shrink-0 ${active ? "text-emerald" : "text-fg-secondary"}`}
              aria-hidden="true"
            />
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-semibold text-fg">{label}</span>
              <span className="block text-xs text-fg-secondary">{description}</span>
            </span>
            {active ? (
              <Check className="h-4 w-4 shrink-0 text-emerald" aria-hidden="true" />
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

export interface TopicTriggerButtonProps {
  readonly topic: QuestionTopic;
  readonly onSelectTopic: (topic: QuestionTopic) => void;
  readonly disabled?: boolean;
  readonly testId: string;
}

/** The left half of the Casual row, in the lobby and at Full Time. It brings its own sheet. */
export function TopicTriggerButton({
  topic,
  onSelectTopic,
  disabled,
  testId,
}: TopicTriggerButtonProps) {
  // The floating panels clip what is inside them, so the sheet goes to the shell around them.
  const [sheetHost, setSheetHost] = useState<Element | null>(null);
  const { label } = QUESTION_TOPIC_METADATA[topic];

  return (
    <>
      <button
        type="button"
        disabled={disabled}
        aria-haspopup="dialog"
        aria-label={`Topic: ${label}`}
        onClick={(event) => {
          // Safari does not focus a clicked button, and the sheet gives focus back to what had it.
          event.currentTarget.focus({ preventScroll: true });
          setSheetHost(event.currentTarget.closest("[data-shell-mode]") ?? document.body);
        }}
        onKeyDown={(event) => {
          // The Enter that confirmed a topic, still held down, would open the sheet again.
          if (event.key === "Enter" && event.repeat) event.preventDefault();
        }}
        data-testid={testId}
        className="btn btn-secondary h-[52px] w-full min-w-0 lg:h-12"
      >
        <span className="btn-face min-w-0 px-2 text-left">
          <span className="min-w-0 flex-1">
            {/* The arrow sits up here because "National Teams" needs the whole width on a small phone. */}
            <span className="flex items-center gap-1 text-xs leading-4 font-medium text-fg-secondary">
              Topic
              <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            </span>
            <span className="block truncate text-sm leading-5 font-bold">{label}</span>
          </span>
        </span>
      </button>
      {sheetHost
        ? createPortal(
            <TopicPickerSheet
              open
              selectedTopic={topic}
              onSelectTopic={onSelectTopic}
              onClose={() => setSheetHost(null)}
            />,
            sheetHost
          )
        : null}
    </>
  );
}
