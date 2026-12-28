"use client";

import { User } from "lucide-react";
import type { SkinDefinition } from "@/contracts/skins";
import { ShirtThumbnail, useDevicePixelRatio } from "@/components/tabs/LockerRoomCanvas";

/** Last button of the top bar: "Sign in" for a guest, the player's shirt and name after that. */
export function AccountButton({
  signedIn,
  displayName,
  skin,
  isCurrent,
  onPress,
}: {
  readonly signedIn: boolean;
  readonly displayName: string | null;
  readonly skin: SkinDefinition;
  readonly isCurrent: boolean;
  readonly onPress: () => void;
}) {
  const dpr = useDevicePixelRatio();
  const label = signedIn ? (displayName ?? "Profile") : "Sign in";
  return (
    <button
      type="button"
      onClick={onPress}
      aria-label={signedIn ? `Your profile: ${label}` : label}
      aria-current={isCurrent ? "page" : undefined}
      title={signedIn ? "Your profile" : "Sign in"}
      data-sfx="tap"
      data-testid="header-account"
      className={`tactile-press inline-flex h-11 min-w-11 shrink-0 items-center justify-center gap-2 rounded-control border bg-raised text-sm font-semibold min-[1200px]:px-3 ${
        signedIn ? "border-emerald text-fg" : "border-line-strong text-fg-secondary hover:text-fg"
      }`}
    >
      {signedIn ? (
        <ShirtThumbnail skin={skin} dpr={dpr} size={1} />
      ) : (
        <User className="h-4 w-4 shrink-0" aria-hidden="true" />
      )}
      <span className="hidden max-w-36 truncate min-[1200px]:inline">{label}</span>
    </button>
  );
}
