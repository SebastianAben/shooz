"use client";

export interface KickOffPlateProps {
  readonly visible: boolean;
  /** Second line, for a Casual match on one topic. */
  readonly topicLabel?: string | null;
}

export function KickOffPlate({ visible, topicLabel }: KickOffPlateProps) {
  return (
    <div
      aria-hidden="true"
      data-testid="kickoff-plate"
      className={`motion-move kickoff-plate pointer-events-none fixed inset-x-0 flex justify-center transition-[opacity,transform] duration-[160ms] ease-[var(--ease-out)] ${
        visible ? "scale-100 opacity-100" : "scale-[0.96] opacity-0"
      }`}
    >
      <div
        className="notch-chip border border-gold px-3 py-1 text-center"
        style={{ backgroundColor: "var(--shooz-scrim)" }}
      >
        <span className="font-display wordmark-shadow text-display-2 text-gold uppercase">
          KICK OFF!
        </span>
        {topicLabel ? (
          <span
            data-testid="kickoff-topic"
            className="block font-display text-display-1 whitespace-nowrap text-fg uppercase"
          >
            {topicLabel.toUpperCase()}
          </span>
        ) : null}
      </div>
    </div>
  );
}
