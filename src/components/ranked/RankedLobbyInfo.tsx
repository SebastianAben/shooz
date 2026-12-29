"use client";

import { useEffect, useState } from "react";
import { RANKED_REWARD_RULES, RANKED_RULES, type RankedStatus } from "@/contracts/ranked";
import { DivisionBadge } from "./DivisionBadge";
import { formatPoints, formatTimeLeft, getDivisionMeta, getDivisionProgress } from "./rankedText";

const CLOSED_TEXT = {
  accounts_off: "Ranked is offline right now.",
  sign_in: "Sign in to climb the divisions.",
  account_setup: "Finish setting up your account to play Ranked.",
} as const;

export interface RankedLobbyInfoProps {
  readonly status: RankedStatus;
  /** The bar only appears on the chosen card, to keep the other two in view. */
  readonly selected: boolean;
}

function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

/** Inside the mode card, which is a button: only spans here. */
export function RankedLobbyInfo({ status, selected }: RankedLobbyInfoProps) {
  const now = useNow();
  if (!status.open) {
    return (
      <span data-testid="ranked-closed" className="text-sm font-medium text-fg-secondary">
        {CLOSED_TEXT[status.reason]} {RANKED_RULES.matchesPerWeek} matches a week, no skin bonus.
      </span>
    );
  }

  const { share, next } = getDivisionProgress(status.division, status.rating);
  const resetsIn = formatTimeLeft(Date.parse(status.weekEndsAtIso) - now);
  return (
    <span className="ranked-lobby" data-testid="ranked-lobby">
      <span className="flex items-center gap-2.5">
        <DivisionBadge division={status.division} size={32} className="shrink-0" />
        <span className="min-w-0 flex-1 truncate text-base font-semibold text-fg">
          {getDivisionMeta(status.division).label}
        </span>
        <span className="flex shrink-0 items-baseline gap-2">
          <span className="text-xs font-semibold text-fg-secondary">Rating</span>
          <span data-testid="ranked-rating" className="tabular font-display text-display-2 leading-none text-gold">
            {formatPoints(status.rating)}
          </span>
        </span>
      </span>

      {selected ? (
        <>
          <span className="flex items-center gap-2.5">
            <span aria-hidden="true" className="ranked-bar flex-1">
              <i style={{ width: `${share * 100}%` }} />
            </span>
            <span className="tabular shrink-0 text-xs font-semibold text-fg-secondary">
              {next ? `${formatPoints(next.pointsAway)} to ${next.label}` : "Highest division"}
            </span>
          </span>
          <span className="flex items-baseline justify-between gap-2 text-sm font-medium text-fg-secondary">
            Best {RANKED_RULES.countedMatches} this week
            <span data-testid="ranked-weekly" className="tabular font-semibold text-fg">
              {formatPoints(status.weeklyScore)} pts
            </span>
          </span>
          <span data-testid="ranked-reward-hint" className="text-xs font-medium text-fg-secondary">
            {RANKED_REWARD_RULES.minMatches} matches a week earn Gacha Tickets, paid on Monday.
          </span>
        </>
      ) : null}

      <span data-testid="ranked-matches-left" className="tabular text-xs font-semibold text-fg-secondary">
        {status.openMatchId !== null ? (
          <span className="text-gold">Match in progress. The clock may still be running.</span>
        ) : status.matchesLeft > 0 ? (
          `${status.matchesLeft} of ${RANKED_RULES.matchesPerWeek} matches left · New week in ${resetsIn}`
        ) : (
          `All ${RANKED_RULES.matchesPerWeek} matches played · New week in ${resetsIn}`
        )}
      </span>
    </span>
  );
}
