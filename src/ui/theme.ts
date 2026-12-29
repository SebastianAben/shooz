import { THEME_IDS, type ThemeId } from "@/contracts/game";
import type { UserPreferencesRepository } from "@/contracts/repositories";
import { createLocalUserPreferencesRepository } from "@/repositories/local/userPreferencesRepository";

export const THEME_COOKIE_NAME = "shooz_theme" as const;
export const MOTION_COOKIE_NAME = "shooz_motion" as const;
export const THEME_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 365;

export type MotionPreference = "system" | "reduce" | "full";

export const MOTION_PREFERENCES: readonly MotionPreference[] = [
  "system",
  "reduce",
  "full",
] as const;

export function isThemeId(value: unknown): value is ThemeId {
  return (
    typeof value === "string" &&
    (THEME_IDS as readonly string[]).includes(value)
  );
}

export function isMotionPreference(value: unknown): value is MotionPreference {
  return (
    typeof value === "string" &&
    (MOTION_PREFERENCES as readonly string[]).includes(value)
  );
}

/**
 * Winter Shooz ("christmas") is the seasonal default from 1 December to 15 January (UTC).
 * Outside that season, defaults to Matchday Night ("matchday").
 */
export function getDefaultThemeForDate(now: Date = new Date()): ThemeId {
  const month = now.getUTCMonth();
  return month === 11 || (month === 0 && now.getUTCDate() <= 15) ? "christmas" : "matchday";
}

/**
 * Resolves the initial theme from an explicit shooz_theme cookie if valid,
 * otherwise falls back to the seasonal default.
 */
export function resolveInitialTheme(
  cookieValue: string | null | undefined,
  now: Date = new Date()
): ThemeId {
  if (isThemeId(cookieValue)) {
    return cookieValue;
  }
  return getDefaultThemeForDate(now);
}

export function resolveInitialMotionPreference(
  cookieValue: string | null | undefined
): MotionPreference {
  if (isMotionPreference(cookieValue)) {
    return cookieValue;
  }
  return "system";
}

export function resolveEffectiveReducedMotion(
  preference: MotionPreference,
  systemPrefersReduced: boolean
): boolean {
  if (preference === "reduce") {
    return true;
  }
  if (preference === "full") {
    return false;
  }
  return systemPrefersReduced;
}

export function readCookieValue(
  cookieString: string | undefined,
  name: string
): string | null {
  if (!cookieString) {
    return null;
  }
  const pairs = cookieString.split(";");
  for (const pair of pairs) {
    const [rawKey, ...rawRest] = pair.trim().split("=");
    if (rawKey === name) {
      return decodeURIComponent(rawRest.join("="));
    }
  }
  return null;
}

export function buildCookieAssignment(
  name: string,
  value: string,
  maxAgeSeconds: number = THEME_COOKIE_MAX_AGE_SECONDS
): string {
  return `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=${maxAgeSeconds}; SameSite=Lax`;
}

/**
 * Client-side theme setter:
 * 1. Writes the shooz_theme cookie for SSR consistency on next load.
 * 2. Updates <html data-theme="..."> immediately with zero reload.
 * 3. Mirrors the choice to UserPreferencesRepository.
 */
export async function setClientTheme(
  theme: ThemeId,
  preferencesRepo: UserPreferencesRepository = createLocalUserPreferencesRepository()
): Promise<void> {
  if (typeof document !== "undefined") {
    document.cookie = buildCookieAssignment(THEME_COOKIE_NAME, theme);
    document.documentElement.dataset.theme = theme;
  }
  await preferencesRepo.savePreferences({ theme });
}

/**
 * Client-side motion setter:
 * - "reduce" writes <html data-motion="reduce">
 * - "full" writes <html data-motion="full">
 * - "system" removes data-motion so @media (prefers-reduced-motion: reduce) governs
 */
export async function setClientMotionPreference(
  preference: MotionPreference,
  systemPrefersReduced: boolean,
  preferencesRepo: UserPreferencesRepository = createLocalUserPreferencesRepository()
): Promise<boolean> {
  if (typeof document !== "undefined") {
    document.cookie = buildCookieAssignment(MOTION_COOKIE_NAME, preference);
    if (preference === "system") {
      delete document.documentElement.dataset.motion;
    } else {
      document.documentElement.dataset.motion = preference;
    }
  }
  const reducedMotion = resolveEffectiveReducedMotion(
    preference,
    systemPrefersReduced
  );
  await preferencesRepo.savePreferences({ reducedMotion });
  return reducedMotion;
}
