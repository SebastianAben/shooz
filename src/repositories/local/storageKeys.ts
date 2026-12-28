export type StorageKeyScope = "device" | "player";
export type StorageMedium = "localStorage" | "sessionStorage" | "cookie";

export interface StorageKeyDefinition {
  readonly key: string;
  readonly match: "exact" | "prefix";
  readonly scope: StorageKeyScope;
  readonly medium: StorageMedium;
  readonly note: string;
}

export const COMPLETED_MATCH_STORAGE_PREFIX =
  "shooz:completed_local_match:v1:";
export const PLAYER_TAG_STORAGE_KEY = "shooz:player_tag:v1";

/**
 * Single source of truth classifying every `shooz:` and `shooz_` storage/cookie key
 * in `src/` as either "device" (survives sign-out) or "player" (wiped on sign-out and non-bring login).
 */
export const STORAGE_KEYS = [
  {
    key: "shooz_theme",
    match: "exact",
    scope: "device",
    medium: "cookie",
    note: "Visual theme preference (matchday/christmas).",
  },
  {
    key: "shooz_motion",
    match: "exact",
    scope: "device",
    medium: "cookie",
    note: "Reduced motion preference.",
  },
  {
    key: "shooz_device_id",
    match: "exact",
    scope: "device",
    medium: "cookie",
    note: "Guest device UUID backup cookie; cleared by server only on bring.",
  },
  {
    key: "shooz:device_id:v1",
    match: "exact",
    scope: "device",
    medium: "localStorage",
    note: "Guest device UUID; stays on sign-out unless moved to an account.",
  },
  {
    key: "shooz:user_preferences:v1",
    match: "exact",
    scope: "device",
    medium: "localStorage",
    note: "Device preferences (sound, theme, reducedMotion stay; goalSkinId and equippedSkinId cleared on player switch).",
  },
  {
    key: "shooz_session_marker",
    match: "exact",
    scope: "player",
    medium: "cookie",
    note: "HttpOnly marker cookie detecting expired account sessions; cleared by server.",
  },
  {
    key: PLAYER_TAG_STORAGE_KEY,
    match: "exact",
    scope: "player",
    medium: "localStorage",
    note: "Opaque tag of the last active player to detect non-bring logins.",
  },
  {
    key: "shooz:wallet_view:v1",
    match: "exact",
    scope: "player",
    medium: "localStorage",
    note: "Cached server wallet snapshot tagged by player.",
  },
  {
    key: "shooz:open_pull:v1",
    match: "exact",
    scope: "player",
    medium: "sessionStorage",
    note: "Unfinished gacha pull tagged by player.",
  },
  {
    key: "shooz:daily_progress:v1",
    match: "exact",
    scope: "player",
    medium: "localStorage",
    note: "Local Daily streak and history cache.",
  },
  {
    key: "shooz:recent_matches:v1",
    match: "exact",
    scope: "player",
    medium: "localStorage",
    note: "Local recent match summaries.",
  },
  {
    key: COMPLETED_MATCH_STORAGE_PREFIX,
    match: "prefix",
    scope: "player",
    medium: "localStorage",
    note: "Prefix for completed local match summaries.",
  },
  {
    key: "shooz_reports",
    match: "exact",
    scope: "player",
    medium: "localStorage",
    note: "Local missing-answer report queue.",
  },
] as const satisfies readonly StorageKeyDefinition[];

export function findStorageKeyDefinition(
  key: string
): StorageKeyDefinition | undefined {
  return STORAGE_KEYS.find((def) =>
    def.match === "exact" ? def.key === key : key.startsWith(def.key)
  );
}
