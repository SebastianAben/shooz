"use client";

import { useEffect, useState } from "react";
import type { MatchRepository } from "@/contracts/repositories";
import type { MatchSummary } from "@/contracts/trivia";
import { MODE_DISPLAY_META } from "@/components/match/ModeCard";
import { tintedChipBackground } from "@/ui/tokens";

export interface RecentMatchesProps {
  readonly matchRepo: MatchRepository;
  readonly refreshKey: number;
}

/** The player's own last matches, under the rankings. */
export function RecentMatches({ matchRepo, refreshKey }: RecentMatchesProps) {
  const [matches, setMatches] = useState<readonly MatchSummary[]>([]);
  useEffect(() => {
    let cancelled = false;
    void matchRepo.listRecentMatches(5).then(
      (next) => {
        if (!cancelled) setMatches(next);
      },
      () => {
        // The rankings above say when there is no connection.
      }
    );
    return () => {
      cancelled = true;
    };
  }, [matchRepo, refreshKey]);

  if (matches.length === 0) return null;
  return (
    <section aria-labelledby="recent-title" className="board__panel board__recent">
      <h3 id="recent-title" className="px-1 text-xs font-semibold text-fg-secondary">
        Your recent matches
      </h3>
      <ul className="grid gap-1">
        {matches.map((match) => {
          const { chip, accentVar } = MODE_DISPLAY_META[match.mode];
          return (
            <li key={match.matchId} className="flex items-center justify-between gap-2 bg-surface px-2.5 py-2 text-xs">
              <span className="flex items-center gap-2">
                <span
                  className="notch-chip border px-1.5 py-0.5 font-display text-display-1 uppercase"
                  style={{ color: accentVar, borderColor: accentVar, backgroundColor: tintedChipBackground(accentVar) }}
                >
                  {chip}
                </span>
                <span className="tabular text-fg-muted">{match.completedAtIso.slice(0, 10)}</span>
              </span>
              <span className="tabular font-bold text-gold">{match.totalScore} pts</span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
