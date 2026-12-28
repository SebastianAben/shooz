import {
  PLAYER_TAG_HEADER,
  type IdentityEvent,
  type IdentityEventCode,
} from "@/contracts/account";
import {
  createSafeLocalStorage,
  removeStorageKeysByPrefix,
  type KeyValueStore,
} from "@/repositories/local/storage";
import {
  PLAYER_TAG_STORAGE_KEY,
  STORAGE_KEYS,
  type StorageKeyDefinition,
} from "@/repositories/local/storageKeys";
import { LOCAL_PREFERENCES_STORAGE_KEY } from "@/repositories/local/userPreferencesRepository";

export { PLAYER_TAG_HEADER } from "@/contracts/account";
export type { IdentityEvent, IdentityEventCode } from "@/contracts/account";

export type IdentityEventListener = (event: IdentityEvent) => void;

const IDENTITY_EVENT_CODES = new Set<IdentityEventCode>([
  "PLAYER_CHANGED",
  "SIGN_IN_AGAIN",
  "GUEST_MOVED",
  "ACCOUNT_SETUP_NEEDED",
]);

let currentPlayerTag: string | null = null;
const identityListeners = new Set<IdentityEventListener>();
const memoryCleaners = new Set<() => void>();

export function isIdentityEventCode(code: string): code is IdentityEventCode {
  return IDENTITY_EVENT_CODES.has(code as IdentityEventCode);
}

export function getCurrentPlayerTag(): string | null {
  return currentPlayerTag;
}

export function setCurrentPlayerTag(tag: string | null): void {
  currentPlayerTag = tag && tag.length > 0 ? tag : null;
}

export function readStoredPlayerTag(
  store: KeyValueStore = createSafeLocalStorage()
): string | null {
  const val = store.getItem(PLAYER_TAG_STORAGE_KEY)?.trim();
  return val && val.length > 0 ? val : null;
}

export function writeStoredPlayerTag(
  tag: string | null,
  store: KeyValueStore = createSafeLocalStorage()
): void {
  if (tag && tag.length > 0) {
    store.setItem(PLAYER_TAG_STORAGE_KEY, tag);
  } else {
    store.removeItem(PLAYER_TAG_STORAGE_KEY);
  }
}

export function subscribeIdentityEvents(
  listener: IdentityEventListener
): () => void {
  identityListeners.add(listener);
  return () => {
    identityListeners.delete(listener);
  };
}

export function emitIdentityEvent(event: IdentityEvent): void {
  for (const listener of [...identityListeners]) {
    try {
      listener(event);
    } catch {
      // One listener failing must not stop others from receiving the identity event.
    }
  }
}

export function registerPlayerMemoryCleaner(cleaner: () => void): () => void {
  memoryCleaners.add(cleaner);
  return () => {
    memoryCleaners.delete(cleaner);
  };
}

/**
 * Captures `X-Shooz-Player-Tag` from an identity route response.
 * On first response in this tab, adopts the tag. If a later response carries a
 * different player's tag, emits `PLAYER_CHANGED` without overwriting the tab's tag
 * so any mutating call from this stale tab is still rejected by the server.
 */
export function observePlayerTagFromResponse(
  response: Response,
  store: KeyValueStore = createSafeLocalStorage()
): string | null {
  const nextTag = response.headers.get(PLAYER_TAG_HEADER)?.trim() || null;
  if (!nextTag) {
    return currentPlayerTag;
  }
  if (currentPlayerTag === null) {
    currentPlayerTag = nextTag;
    if (readStoredPlayerTag(store) === null) {
      writeStoredPlayerTag(nextTag, store);
    }
    return nextTag;
  }
  if (currentPlayerTag !== nextTag) {
    emitIdentityEvent({
      code: "PLAYER_CHANGED",
      message: "The active player changed in another tab.",
    });
  }
  return nextTag;
}

function scrubPlayerFieldsFromPreferences(store: KeyValueStore): void {
  const raw = store.getItem(LOCAL_PREFERENCES_STORAGE_KEY);
  if (!raw) return;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return;
    }
    const next: Record<string, unknown> = { ...parsed };
    delete next.goalSkinId;
    next.equippedSkinId = null;
    store.setItem(LOCAL_PREFERENCES_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Keep unreadable preferences untouched rather than dropping sound/theme settings.
  }
}

export interface ClearPlayerBrowserDataOptions {
  readonly store?: KeyValueStore;
  readonly onClearMemory?: () => void;
}

/**
 * Removes all player-scoped data from browser storage and in-memory caches while
 * keeping device preferences (sound, theme, reduced motion) and the device's guest id.
 */
export function clearPlayerBrowserData(
  options: ClearPlayerBrowserDataOptions = {}
): void {
  const store = options.store ?? createSafeLocalStorage();

  const defs: readonly StorageKeyDefinition[] = STORAGE_KEYS;
  for (const def of defs) {
    if (def.scope !== "player") continue;

    if (def.medium === "localStorage") {
      if (def.match === "exact") {
        store.removeItem(def.key);
      } else {
        removeStorageKeysByPrefix(def.key, store);
      }
    } else if (def.medium === "sessionStorage") {
      if (typeof window !== "undefined") {
        try {
          if (def.match === "exact") {
            window.sessionStorage.removeItem(def.key);
          } else {
            const keys: string[] = [];
            for (let i = 0; i < window.sessionStorage.length; i += 1) {
              const k = window.sessionStorage.key(i);
              if (k && k.startsWith(def.key)) keys.push(k);
            }
            for (const k of keys) {
              window.sessionStorage.removeItem(k);
            }
          }
        } catch {
          // Ignore sessionStorage restrictions.
        }
      }
    }
  }

  scrubPlayerFieldsFromPreferences(store);
  currentPlayerTag = null;

  for (const cleaner of memoryCleaners) {
    try {
      cleaner();
    } catch {
      // Ignore cleanup errors.
    }
  }
  options.onClearMemory?.();
}

export function resetClientIdentityForTesting(): void {
  currentPlayerTag = null;
  identityListeners.clear();
  for (const cleaner of memoryCleaners) {
    try {
      cleaner();
    } catch {
      // Ignore cleanup errors.
    }
  }
}
