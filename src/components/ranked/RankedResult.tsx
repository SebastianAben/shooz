"use client";

import { useEffect, useState } from "react";
import { RANKED_RULES, type RankedMatchResult } from "@/contracts/ranked";
import { MATCH_UI_TIMING } from "@/components/match/timing";
import { isHigherDivision } from "@/engine/ranked/ladder";
import { DivisionBadge } from "./DivisionBadge";
import { formatPoints, getDivisionMeta, getDivisionProgress } from "./rankedText";

const BAR_MS = 300;

/** "before" while the total counts up, "moving" while the bar runs, then "after". */
type Step = "before" | "moving" | "after";

export interface RankedResultProps {
  readonly result: RankedMatchResult;
  /** Started before Monday and finished after it: the match counts for the week that is over. */
  readonly isPastWeek?: boolean;
  readonly reducedMotion: boolean;
}

/** What a Ranked match changed, on Full Time. */
export function RankedResult({ result, isPastWeek = false, reducedMotion }: RankedResultProps) {
  const [step, setStep] = useState<Step>("before");
  const shown: Step = reducedMotion ? "after" : step;

  useEffect(() => {
    if (reducedMotion) return;
    const moving = window.setTimeout(() => setStep("moving"), MATCH_UI_TIMING.totalCountUpMs);
    const after = window.setTimeout(() => setStep("after"), MATCH_UI_TIMING.totalCountUpMs + BAR_MS);
    return () => {
      window.clearTimeout(moving);
      window.clearTimeout(after);
    };
  }, [reducedMotion]);

  const { divisionBefore, divisionAfter, ratingBefore, ratingAfter, weeklyScoreBefore, weeklyScoreAfter } = result;
  const promoted = isHigherDivision(divisionAfter, divisionBefore);
  const relegated = isHigherDivision(divisionBefore, divisionAfter);
  const division = shown === "after" ? divisionAfter : divisionBefore;
  const settled = getDivisionProgress(divisionAfter, ratingAfter);
  const share =
    shown === "after" ? settled.share
    : shown === "before" ? getDivisionProgress(divisionBefore, ratingBefore).share
    : promoted ? 1
    : relegated ? 0
    : settled.share;
  const change = ratingAfter - ratingBefore;
  const weeklyGain = weeklyScoreAfter - weeklyScoreBefore;

  return (
    <section aria-label="Ranked result" data-testid="ranked-result" className="ranked-result notch-panel">
      <div className="flex items-center gap-3">
        <span className="ranked-stamp" data-stamping={promoted && shown === "after" ? "" : undefined}>
          <DivisionBadge division={division} size={48} />
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-base font-semibold text-fg">{getDivisionMeta(division).label}</p>
          <p className="flex flex-wrap items-baseline gap-x-2">
            <span className="text-xs font-semibold text-fg-secondary">Rating</span>
            <span data-testid="ranked-result-rating" className="tabular font-display text-display-1 leading-none text-fg">
              <span className="text-fg-muted">{formatPoints(ratingBefore)}</span>{" "}
              <span className="sr-only">to</span>
              <span aria-hidden="true" className="font-sans text-sm text-fg-muted">→</span> {formatPoints(ratingAfter)}
            </span>
            <span
              data-testid="ranked-result-change"
              className={`tabular text-sm font-semibold ${change > 0 ? "text-emerald" : change < 0 ? "text-danger" : "text-fg-secondary"}`}
            >
              {change > 0 ? `▲ +${formatPoints(change)}` : change < 0 ? `▼ −${formatPoints(-change)}` : "No change"}
            </span>
          </p>
        </div>
      </div>

      <div>
        <span aria-hidden="true" className="ranked-bar" data-jump={shown === "after" && (promoted || relegated) ? "" : undefined}>
          <i style={{ width: `${share * 100}%` }} />
        </span>
        <p className="tabular mt-1.5 text-xs font-semibold text-fg-secondary">
          {promoted ? (
            <span data-testid="ranked-promoted" className="text-sm text-gold">
              Promoted to {getDivisionMeta(divisionAfter).label}!
            </span>
          ) : relegated ? (
            <span data-testid="ranked-relegated">Now in {getDivisionMeta(divisionAfter).label}</span>
          ) : settled.next ? (
            `${formatPoints(settled.next.pointsAway)} to ${settled.next.label}`
          ) : (
            "Highest division"
          )}
        </p>
      </div>

      <dl className="ranked-result__lines tabular">
        <div>
          <dt>Best {RANKED_RULES.countedMatches} {isPastWeek ? "last week" : "this week"}</dt>
          <dd data-testid="ranked-result-weekly">
            {formatPoints(weeklyScoreAfter)} pts
            <span className={weeklyGain > 0 ? "text-emerald" : "text-fg-muted"}>
              {weeklyGain > 0 ? ` +${formatPoints(weeklyGain)}` : " unchanged"}
            </span>
          </dd>
        </div>
        {isPastWeek ? null : (
          <div>
            <dt>Matches left this week</dt>
            <dd data-testid="ranked-result-left">{result.matchesLeft}</dd>
          </div>
        )}
      </dl>
    </section>
  );
}
