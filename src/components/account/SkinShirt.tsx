import type { SkinDefinition } from "@/contracts/skins";
import { ShirtThumbnail } from "@/components/tabs/LockerRoomCanvas";
import { SKIN_RARITY_TOKENS } from "@/ui/tokens";

/** One shirt of a collection, as a list item. */
export function SkinShirt({
  skin,
  dpr,
  size,
  owned = true,
}: {
  readonly skin: SkinDefinition;
  readonly dpr: number;
  readonly size?: number;
  readonly owned?: boolean;
}) {
  const rarity = SKIN_RARITY_TOKENS[skin.rarity];
  return (
    <li
      className="skin-shirt"
      data-owned={owned}
      title={skin.name}
      style={owned ? { borderColor: rarity.colorVar, color: rarity.colorVar } : undefined}
    >
      <span className="sr-only">
        {skin.name}
        {owned ? "" : ", not owned yet"},
      </span>
      <ShirtThumbnail skin={skin} dpr={dpr} size={size} />
      <span className="text-[11px] leading-3 font-bold whitespace-nowrap">
        <span aria-hidden="true">{rarity.glyph}</span> {skin.rarity}
      </span>
    </li>
  );
}
