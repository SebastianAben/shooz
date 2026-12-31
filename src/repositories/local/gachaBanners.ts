import { christmasSeasonAt } from "@/contracts/christmasSeason";
import type { GachaBanner } from "@/contracts/skins";
import { SKIN_ROSTER } from "./skinRoster";

/** The other banners of PRD §5.3 wait until their category has a skin of every rarity. */
export const ALL_STAR_MIX: GachaBanner = {
  id: "all-star-mix",
  name: "All-Star Mix",
  type: "all_star_mix",
  description: "Every skin that is here all year.",
  featuredSkinIds: [],
  poolSkinIds: SKIN_ROSTER.filter((skin) => !skin.isSeasonalChristmas).map((skin) => skin.id),
  costShoozCoins: 100,
  costGachaTickets: 1,
  tenPullDiscountPercent: 0,
  isActive: true,
  startsAtIso: "2026-12-25T00:00:00.000Z",
  endsAtIso: null,
};

const FESTIVE_SKIN_IDS = SKIN_ROSTER.filter((skin) => skin.isSeasonalChristmas).map((skin) => skin.id);

/** PB15: the Commons are ordinary, everything rarer is festive. The id stays, so its promises wait a year. */
const CHRISTMAS_LIMITED: Omit<GachaBanner, "startsAtIso" | "endsAtIso"> = {
  id: "christmas-limited",
  name: "Christmas Limited",
  type: "christmas_limited",
  description: "Every Rare or better is a Christmas skin.",
  featuredSkinIds: FESTIVE_SKIN_IDS,
  poolSkinIds: [
    ...FESTIVE_SKIN_IDS,
    ...SKIN_ROSTER.filter((skin) => skin.rarity === "C" && !skin.isSeasonalChristmas).map((skin) => skin.id),
  ],
  costShoozCoins: ALL_STAR_MIX.costShoozCoins,
  costGachaTickets: ALL_STAR_MIX.costGachaTickets,
  tenPullDiscountPercent: 0,
  isActive: true,
};

/** The banners open at `now`, All-Star Mix first. */
export function gachaBannersAt(now: Date): readonly GachaBanner[] {
  const season = christmasSeasonAt(now);
  return season
    ? [ALL_STAR_MIX, { ...CHRISTMAS_LIMITED, startsAtIso: season.startsAtIso, endsAtIso: season.endsAtIso }]
    : [ALL_STAR_MIX];
}
