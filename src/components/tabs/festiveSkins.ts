import type { SkinDefinition } from "@/contracts/skins";

/**
 * The skins to show: festive ones in their season, and all year the ones the player has. Nobody sees a
 * skin that cannot be had. Gives back `skins` itself when nothing is left out.
 */
export function skinsOnShow(
  skins: readonly SkinDefinition[],
  inSeason: boolean,
  keepIds: readonly string[]
): readonly SkinDefinition[] {
  return inSeason ? skins : skins.filter((skin) => !skin.isSeasonalChristmas || keepIds.includes(skin.id));
}

/** The squad that is here all year. Festive skins are extra, so they never leave it incomplete. */
export const yearRound = (skins: readonly SkinDefinition[]): readonly SkinDefinition[] =>
  skins.filter((skin) => !skin.isSeasonalChristmas);
