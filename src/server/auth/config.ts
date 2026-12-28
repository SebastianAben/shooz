import { TriviaServiceError } from "@/server/wallet/serviceError";

export const REQUIRED_AUTH_ENV_VARS = [
  "DATABASE_URL",
  "BETTER_AUTH_SECRET",
  "BETTER_AUTH_URL",
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
] as const;

export type RequiredAuthEnvVar = (typeof REQUIRED_AUTH_ENV_VARS)[number];

/** Long-lived marker cookie holding no ID; detects expired session cookies deleted by the browser. */
export const SESSION_MARKER_COOKIE = "shooz_session_marker";
export const SESSION_MARKER_MAX_AGE_SECONDS = 400 * 24 * 60 * 60;
export const SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
export const SESSION_UPDATE_AGE_SECONDS = 24 * 60 * 60;

export interface ResolvedAuthEnv {
  readonly databaseUrl: string;
  readonly secret: string;
  readonly baseUrl: string;
  readonly googleClientId: string;
  readonly googleClientSecret: string;
}

export type AuthConfigState =
  | { readonly enabled: true; readonly config: ResolvedAuthEnv }
  | { readonly enabled: false; readonly missing: readonly RequiredAuthEnvVar[] };

interface GlobalAuthWarningState {
  __shoozAuthMissingWarnedKey?: string;
}

const globalForWarn = globalThis as unknown as GlobalAuthWarningState;

function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function getAuthConfig(
  env: Readonly<Record<string, string | undefined>> = process.env
): AuthConfigState {
  const databaseUrl = env.DATABASE_URL?.trim() ?? "";
  const secret = env.BETTER_AUTH_SECRET?.trim() ?? "";
  const baseUrl = env.BETTER_AUTH_URL?.trim() ?? "";
  const googleClientId = env.GOOGLE_CLIENT_ID?.trim() ?? "";
  const googleClientSecret = env.GOOGLE_CLIENT_SECRET?.trim() ?? "";

  const values: Record<RequiredAuthEnvVar, string> = {
    DATABASE_URL: databaseUrl,
    BETTER_AUTH_SECRET: secret,
    BETTER_AUTH_URL: baseUrl,
    GOOGLE_CLIENT_ID: googleClientId,
    GOOGLE_CLIENT_SECRET: googleClientSecret,
  };

  const missing: RequiredAuthEnvVar[] = [];
  let setCount = 0;
  for (const name of REQUIRED_AUTH_ENV_VARS) {
    if (values[name].length > 0) {
      setCount += 1;
    } else {
      missing.push(name);
    }
  }

  if (missing.length > 0) {
    if (setCount > 0) {
      const key = `missing:${missing.join(",")}`;
      if (globalForWarn.__shoozAuthMissingWarnedKey !== key) {
        globalForWarn.__shoozAuthMissingWarnedKey = key;
        console.warn(
          `[auth] Accounts are off; missing environment variables: ${missing.join(", ")}`
        );
      }
    }
    return { enabled: false, missing };
  }

  if (!isValidHttpUrl(baseUrl)) {
    const key = "invalid:BETTER_AUTH_URL";
    if (globalForWarn.__shoozAuthMissingWarnedKey !== key) {
      globalForWarn.__shoozAuthMissingWarnedKey = key;
      console.warn(
        "[auth] Accounts are off; BETTER_AUTH_URL must be a valid http(s) URL."
      );
    }
    return { enabled: false, missing: ["BETTER_AUTH_URL"] };
  }

  return {
    enabled: true,
    config: {
      databaseUrl,
      secret,
      baseUrl: baseUrl.replace(/\/+$/, ""),
      googleClientId,
      googleClientSecret,
    },
  };
}

export function resetAuthConfigWarningForTesting(): void {
  globalForWarn.__shoozAuthMissingWarnedKey = undefined;
}

/**
 * Accepts only relative paths on our own site (no protocol, host, //, or backslashes).
 */
export function validateReturnPath(raw: unknown, fallback = "/"): string {
  if (raw === undefined) {
    return fallback;
  }
  if (typeof raw !== "string") {
    throw new TriviaServiceError(
      400,
      "INVALID_CALLBACK_URL",
      "Return path must be a relative path on this site."
    );
  }
  if (
    raw.length === 0 ||
    raw.length > 512 ||
    !raw.startsWith("/") ||
    raw.startsWith("//") ||
    raw.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(raw)
  ) {
    throw new TriviaServiceError(
      400,
      "INVALID_CALLBACK_URL",
      "Return path must be a relative path on this site."
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(raw, "https://fk.invalid");
  } catch {
    throw new TriviaServiceError(
      400,
      "INVALID_CALLBACK_URL",
      "Return path must be a relative path on this site."
    );
  }

  if (
    parsed.origin !== "https://fk.invalid" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    !parsed.pathname.startsWith("/")
  ) {
    throw new TriviaServiceError(
      400,
      "INVALID_CALLBACK_URL",
      "Return path must be a relative path on this site."
    );
  }

  return raw;
}
