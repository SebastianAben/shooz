import type { GachaPullRequest } from "@/contracts/gacha";
import {
  getCurrentPlayerTag,
  registerPlayerMemoryCleaner,
} from "@/repositories/api/clientIdentity";

/**
 * The pull that has no answer yet. It outlives the Gacha page and a reload: sending it again with the
 * same id gives the same skins and is paid once, while a new pull would be paid again.
 */
export interface OpenPull {
  readonly request: GachaPullRequest;
  /** The player was told that it did not work, so only another press sends it again. */
  readonly failed: boolean;
  /** Who made it. It is only ever sent for this player, also before the page knows who is playing. */
  readonly playerTag?: string | null;
}

const KEY = "football_krillion:open_pull:v1";
/** For a browser that blocks storage. */
let memory: string | null = null;

registerPlayerMemoryCleaner(() => {
  memory = null;
});

function clearOpenPullStorage(): void {
  memory = null;
  try {
    window.sessionStorage.removeItem(KEY);
  } catch {
    // Already cleared in memory.
  }
}

export function readOpenPull(
  expectedPlayerTag: string | null = getCurrentPlayerTag()
): OpenPull | null {
  let saved = memory;
  try {
    saved = window.sessionStorage.getItem(KEY) ?? memory;
  } catch {
    // The copy in memory is all there is.
  }
  try {
    const parsed = JSON.parse(saved ?? "null") as OpenPull | null;
    if (typeof parsed?.request?.requestId !== "string") {
      return null;
    }
    const storedTag =
      typeof parsed.playerTag === "string" && parsed.playerTag.length > 0
        ? parsed.playerTag
        : null;
    if (expectedPlayerTag !== null && storedTag !== expectedPlayerTag) {
      clearOpenPullStorage();
      return null;
    }
    return {
      request: parsed.request,
      failed: Boolean(parsed.failed),
      ...(storedTag ? { playerTag: storedTag } : {}),
    };
  } catch {
    return null;
  }
}

export function writeOpenPull(
  open: OpenPull | null,
  playerTag: string | null = open?.playerTag ?? getCurrentPlayerTag()
): void {
  if (!open) {
    clearOpenPullStorage();
    return;
  }
  const stored: OpenPull = {
    request: open.request,
    failed: open.failed,
    playerTag: playerTag ?? null,
  };
  memory = JSON.stringify(stored);
  try {
    window.sessionStorage.setItem(KEY, memory);
  } catch {
    // Kept in memory.
  }
}
