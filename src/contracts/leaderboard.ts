export type RankedDivision =
  | "sunday_league"
  | "amateur"
  | "semi_pro"
  | "pro"
  | "world_class"
  | "shooz_legend";

export interface RankedDivisionMetadata {
  readonly id: RankedDivision;
  readonly label: string;
  readonly minRating: number;
  readonly weeklyTicketReward: number;
}

export const RANKED_DIVISIONS: readonly RankedDivisionMetadata[] = [
  {
    id: "sunday_league",
    label: "Sunday League",
    minRating: 0,
    weeklyTicketReward: 1,
  },
  {
    id: "amateur",
    label: "Amateur",
    minRating: 800,
    weeklyTicketReward: 2,
  },
  {
    id: "semi_pro",
    label: "Semi-Pro",
    minRating: 1100,
    weeklyTicketReward: 3,
  },
  {
    id: "pro",
    label: "Pro",
    minRating: 1400,
    weeklyTicketReward: 5,
  },
  {
    id: "world_class",
    label: "World Class",
    minRating: 1750,
    weeklyTicketReward: 7,
  },
  {
    id: "shooz_legend",
    label: "Shooz Legend",
    minRating: 2100,
    weeklyTicketReward: 10,
  },
] as const;
