import { createHash } from "node:crypto";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import {
  authAccounts,
  authSessions,
  authUsers,
  authVerifications,
  getDb,
  getPgErrorCode,
  type FootballKrillionDb,
} from "@/db";
import {
  SESSION_MARKER_COOKIE,
  SESSION_MARKER_MAX_AGE_SECONDS,
  SESSION_MAX_AGE_SECONDS,
  SESSION_UPDATE_AGE_SECONDS,
  getAuthConfig,
  type ResolvedAuthEnv,
} from "./config";

const BETTER_AUTH_SESSION_COOKIE_NAMES = new Set([
  "better-auth.session_token",
  "__Secure-better-auth.session_token",
]);

const STRIPPED_ACCOUNT_TOKENS = {
  accessToken: null,
  refreshToken: null,
  idToken: null,
  accessTokenExpiresAt: null,
  refreshTokenExpiresAt: null,
  scope: null,
} as const;

function extractSafeErrorSummary(value: unknown): string | null {
  if (!(value instanceof Error)) return null;
  let root: unknown = value;
  for (let depth = 0; depth < 5 && root instanceof Error && root.cause; depth += 1) {
    root = root.cause;
  }
  const pgCode = getPgErrorCode(value);
  const rootCode = (root as { readonly code?: unknown } | null)?.code;
  const code = pgCode ?? (typeof rootCode === "string" ? rootCode : undefined);
  const msg = root instanceof Error ? root.message : "Error";
  // Never emit Drizzle query params or emails.
  const cleanMsg = msg.replace(/\bparams:\s*[\s\S]*/i, "").trim().slice(0, 160);
  return code ? `(${code}) ${cleanMsg}` : cleanMsg;
}

function buildAuthInstance(config: ResolvedAuthEnv, db: FootballKrillionDb) {
  return betterAuth({
    baseURL: config.baseUrl,
    secret: config.secret,
    telemetry: { enabled: false },
    emailAndPassword: { enabled: false },
    logger: {
      level: "warn",
      log(level, message, ...args) {
        if (level !== "error" && level !== "warn") return;
        const summary = args
          .map(extractSafeErrorSummary)
          .filter((item): item is string => Boolean(item))
          .join("; ");
        const safeLine = summary
          ? `[auth] ${message}: ${summary}`
          : `[auth] ${message}`;
        if (level === "error") {
          console.error(safeLine);
        } else {
          console.warn(safeLine);
        }
      },
    },
    database: drizzleAdapter(db, {
      provider: "pg",
      schema: {
        user: authUsers,
        session: authSessions,
        account: authAccounts,
        verification: authVerifications,
      },
      transaction: true,
    }),
    socialProviders: {
      google: {
        clientId: config.googleClientId,
        clientSecret: config.googleClientSecret,
        disableDefaultScope: true,
        scope: ["openid", "email"],
        includeGrantedScopes: false,
        mapProfileToUser: () => ({ name: "", image: undefined }),
      },
    },
    session: {
      expiresIn: SESSION_MAX_AGE_SECONDS,
      updateAge: SESSION_UPDATE_AGE_SECONDS,
      cookieCache: { enabled: false },
    },
    account: {
      updateAccountOnSignIn: false,
      accountLinking: {
        enabled: true,
        disableImplicitLinking: true,
      },
    },
    onAPIError: {
      errorURL: "/",
    },
    // The library counts per IP. Behind the proxy it cannot tell visitors apart and would
    // let all players together start only 3 logins per 10 seconds. Limit at the proxy instead.
    rateLimit: { enabled: false },
    advanced: {
      ipAddress: { disableIpTracking: true },
      // Our own assertSameOrigin/withSameOrigin enforces PB10 R9 before auth.handler runs.
      disableCSRFCheck: true,
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user) => ({
            data: { ...user, name: "", image: null },
          }),
        },
        update: {
          before: async (user) => ({
            data: { ...user, name: "", image: null },
          }),
        },
      },
      account: {
        create: {
          before: async (account) => ({
            data: { ...account, ...STRIPPED_ACCOUNT_TOKENS },
          }),
        },
        update: {
          before: async (account) => ({
            data: { ...account, ...STRIPPED_ACCOUNT_TOKENS },
          }),
        },
      },
      session: {
        create: {
          before: async (session) => ({
            data: { ...session, ipAddress: null, userAgent: null },
          }),
        },
        update: {
          before: async (session) => ({
            data: { ...session, ipAddress: null, userAgent: null },
          }),
        },
      },
    },
  });
}

export type FootballKrillionAuth = ReturnType<typeof buildAuthInstance>;

interface GlobalAuthContainer {
  __fkBetterAuth?: FootballKrillionAuth;
  __fkBetterAuthKey?: string;
  __fkBetterAuthDb?: FootballKrillionDb;
}

const globalForAuth = globalThis as unknown as GlobalAuthContainer;

function configFingerprint(config: ResolvedAuthEnv): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        config.databaseUrl,
        config.baseUrl,
        config.googleClientId,
        config.googleClientSecret,
        config.secret,
      ])
    )
    .digest("hex");
}

/**
 * Lazily returns the Better Auth instance when all 5 auth env vars are set, or null otherwise.
 * Never throws at import or build time when env vars are missing.
 */
export function getAuthInstance(): FootballKrillionAuth | null {
  const state = getAuthConfig();
  if (!state.enabled) {
    return null;
  }

  const db = getDb(state.config.databaseUrl);
  if (!db) {
    return null;
  }

  const key = configFingerprint(state.config);
  if (
    globalForAuth.__fkBetterAuth &&
    globalForAuth.__fkBetterAuthKey === key &&
    globalForAuth.__fkBetterAuthDb === db
  ) {
    return globalForAuth.__fkBetterAuth;
  }

  const instance = buildAuthInstance(state.config, db);
  globalForAuth.__fkBetterAuth = instance;
  globalForAuth.__fkBetterAuthKey = key;
  globalForAuth.__fkBetterAuthDb = db;
  return instance;
}

export function resetAuthForTesting(): void {
  globalForAuth.__fkBetterAuth = undefined;
  globalForAuth.__fkBetterAuthKey = undefined;
  globalForAuth.__fkBetterAuthDb = undefined;
}

export function parseCookieHeader(header: string | null): Map<string, string> {
  const map = new Map<string, string>();
  if (!header) return map;
  for (const part of header.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) continue;
    const name = part.slice(0, eqIdx).trim();
    const value = part.slice(eqIdx + 1).trim();
    if (name) {
      map.set(name, value);
    }
  }
  return map;
}

export function hasBetterAuthSessionCookie(request: Request): boolean {
  const cookies = parseCookieHeader(request.headers.get("cookie"));
  for (const name of BETTER_AUTH_SESSION_COOKIE_NAMES) {
    const val = cookies.get(name);
    if (val && val.length > 0) {
      return true;
    }
  }
  return false;
}

export function hasSessionMarkerCookie(request: Request): boolean {
  const cookies = parseCookieHeader(request.headers.get("cookie"));
  const val = cookies.get(SESSION_MARKER_COOKIE);
  return Boolean(val && val.length > 0);
}

export function responseSetsActiveSessionCookie(response: Response): boolean {
  const setCookies =
    typeof response.headers.getSetCookie === "function"
      ? response.headers.getSetCookie()
      : [];
  for (const raw of setCookies) {
    const [pair] = raw.split(";");
    if (!pair) continue;
    const eqIdx = pair.indexOf("=");
    if (eqIdx <= 0) continue;
    const name = pair.slice(0, eqIdx).trim();
    const value = pair.slice(eqIdx + 1).trim();
    if (
      BETTER_AUTH_SESSION_COOKIE_NAMES.has(name) &&
      value.length > 0 &&
      !/max-age=0/i.test(raw)
    ) {
      return true;
    }
  }
  return false;
}

export function buildSessionMarkerCookieHeader(
  isHttps: boolean,
  clear: boolean
): string {
  const parts = [
    `${SESSION_MARKER_COOKIE}=${clear ? "" : "1"}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${clear ? 0 : SESSION_MARKER_MAX_AGE_SECONDS}`,
  ];
  if (isHttps) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

export function buildClearSessionCookieHeaders(isHttps: boolean): readonly string[] {
  const headers: string[] = [buildSessionMarkerCookieHeader(isHttps, true)];
  headers.push(
    `better-auth.session_token=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${isHttps ? "; Secure" : ""}`
  );
  if (isHttps) {
    headers.push(
      "__Secure-better-auth.session_token=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure"
    );
  }
  return headers;
}
