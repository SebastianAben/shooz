"use client";

import type { RankedRewardNews } from "@/contracts/ranked";
import { RANKED_REWARD_RULES } from "@/contracts/ranked";
import { Sheet } from "@/components/ui/Sheet";
import { DivisionBadge } from "./DivisionBadge";
import { formatPoints, getDivisionMeta } from "./rankedText";

export interface WeeklyRewardSheetProps {
  /** Null keeps the sheet closed. */
  readonly news: RankedRewardNews | null;
  readonly onClose: () => void;
  readonly onOpenGacha: () => void;
}

/** How the last Ranked week ended. The tickets are in the wallet before this opens. */
export function WeeklyRewardSheet({ news, onClose, onOpenGacha }: WeeklyRewardSheetProps) {
  const latest = news?.latest;
  const tickets = news?.totalTickets ?? 0;
  return (
    <Sheet
      open={news !== null}
      title="Ranked week over"
      subtitle={latest ? `You finished in ${getDivisionMeta(latest.division).label}.` : undefined}
      onClose={onClose}
    >
      {news && latest ? (
        <div className="grid gap-4" data-testid="weekly-reward">
          <div className="flex items-center gap-4">
            <DivisionBadge division={latest.division} size={64} className="shrink-0" />
            <dl className="ranked-result__lines tabular min-w-0 flex-1" style={{ border: 0, padding: 0 }}>
              <div>
                <dt>Place</dt>
                <dd>
                  {formatPoints(latest.place)} <span className="text-fg-muted">of {formatPoints(latest.players)}</span>
                </dd>
              </div>
              <div>
                <dt>Weekly score</dt>
                <dd>{formatPoints(latest.weeklyScore)} pts</dd>
              </div>
            </dl>
          </div>

          {tickets > 0 ? (
            <p className="border border-gold bg-raised p-3 text-center text-sm font-semibold text-fg">
              <span className="tabular block font-display text-display-2 font-normal text-gold">
                +{tickets} {tickets === 1 ? "Gacha Ticket" : "Gacha Tickets"}
              </span>
              {news.rewardedWeeks > 1 ? `From ${news.rewardedWeeks} weeks. ` : latest.tickets === 0 ? "From an earlier week. " : ""}
              Already in your wallet.
            </p>
          ) : null}
          {latest.tickets === 0 ? (
            <p className="text-sm text-fg-secondary">
              Finish {RANKED_REWARD_RULES.minMatches} Ranked matches in a week to earn Gacha Tickets and the badge.
            </p>
          ) : null}

          <div className="grid gap-2">
            {tickets > 0 ? (
              <button type="button" onClick={onOpenGacha} data-sfx="tap" className="btn btn-primary h-12 w-full">
                <span className="btn-face px-4 text-base">Use {tickets === 1 ? "it" : "them"} in Gacha</span>
              </button>
            ) : null}
            <button type="button" onClick={onClose} data-sfx="tap" className={`btn ${tickets > 0 ? "btn-secondary" : "btn-primary"} h-12 w-full`}>
              <span className="btn-face px-4 text-base">{tickets > 0 ? "Later" : "Got it"}</span>
            </button>
          </div>
        </div>
      ) : null}
    </Sheet>
  );
}
