import { memo } from "react";
import type { RankedDivision } from "@/contracts/leaderboard";
import { DIVISION_BADGE_ART } from "./divisionBadgeArt";

/** Neighbouring pixels of one colour become one rectangle. */
function toRuns(rows: readonly string[]) {
  return rows.flatMap((row, y) =>
    [...row.matchAll(/([^.])\1*/g)].map((run) => ({ x: run.index, y, width: run[0].length, key: run[1]! }))
  );
}

export interface DivisionBadgeProps {
  readonly division: RankedDivision;
  /** A multiple of 16 keeps the pixels square. */
  readonly size?: 16 | 32 | 48 | 64;
  readonly className?: string;
}

/** The name of the division is always written next to it, so the picture is silent. */
export const DivisionBadge = memo(function DivisionBadge({ division, size = 32, className }: DivisionBadgeProps) {
  const { palette, rows } = DIVISION_BADGE_ART[division];
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      shapeRendering="crispEdges"
      aria-hidden="true"
      data-division={division}
      className={className}
    >
      {toRuns(rows).map(({ x, y, width, key }) => (
        <rect key={`${x}-${y}`} x={x} y={y} width={width} height={1} fill={palette[key]} />
      ))}
    </svg>
  );
});
