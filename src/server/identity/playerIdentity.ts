import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { and, eq, lt, sql } from "drizzle-orm";
import type { NextResponse } from "next/server";
import { PLAYER_TAG_HEADER } from "@/contracts/account";
import { DEVICE_ID_COOKIE } from "@/contracts/gacha";
import { DEVICE_ID_PATTERN } from "@/contracts/repositories";
import { getDb, logDbError, players, type ShoozDb } from "@/db";
import {
  getAuthConfig,
  getAuthInstance,
  hasBetterAuthSessionCookie,
  hasSessionMarkerCookie,
  parseCookieHeader,
} from "@/server/auth";
import { TriviaServiceError, isTriviaServiceError } from "@/server/wallet/serviceError";

export { PLAYER_TAG_HEADER } from "@/contracts/account";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const LAST_SEEN_TOUCH_INTERVAL_MS = 24 * 60 * 60 * 1000;

export type ResolvedPlayer =
  | {
      readonly kind: "account";
      readonly playerId: string;
      readonly userId: string;
      readonly playerTag: string;
      readonly setCookies: readonly string[];
    }
  | {
      readonly kind: "guest";
      readonly playerId: string;
      readonly playerTag: string;
      readonly setCookies: readonly [];
    }
  | {
      readonly kind: "anonymous";
      readonly playerId: undefined;
      readonly playerTag?: undefined;
      readonly setCookies: readonly [];
    };

export type RequiredResolvedPlayer = Exclude<
  ResolvedPlayer,
  { readonly kind: "anonymous" }
>;

export interface ResolvePlayerOptions {
  /** When true, missing guest device id throws 400 INVALID_CLIENT_ID. */
  readonly requirePlayer?: boolean;
  /** Legacy POST /api/matches body clientId fallback; header wins, ignored for accounts. */
  readonly fallbackGuestDeviceId?: unknown;
}

export type AccountSessionCheck =
  | { readonly accountsEnabled: false; readonly status: "none" }
  | { readonly accountsEnabled: true; readonly status: "none" }
  | { readonly accountsEnabled: true; readonly status: "expired" }
  | {
      readonly accountsEnabled: true;
      readonly status: "valid";
      readonly userId: string;
      readonly sessionCreatedAt: Date;
      readonly setCookies: readonly string[];
    };

const sessionCheckByRequest = new WeakMap<
  Request,
  Promise<AccountSessionCheck>
>();

const playerContextStorage = new AsyncLocalStorage<ResolvedPlayer>();

/**
 * Deterministic opaque player tag derived from playerId via SHA-256.
 * Never reveals playerId; stays identical across `bring` because playerId does not change.
 */
export function computePlayerTag(playerId: string): string {
  const hex = createHash("sha256")
    // "fk" is from the old game name. Changing it would change every player tag.
    .update(`fk-player-tag:v1:${playerId.toLowerCase()}`)
    .digest("hex");
  return `pt_${hex.slice(0, 24)}`;
}

/** Shared advisory lock key pair for serializing wallet writes, `bring`, and `deleteAccount`. */
export function walletAdvisoryLockKeys(playerId: string): readonly [number, number] {
  const digest = createHash("sha256")
    .update(`fk:wallet:${playerId.toLowerCase()}`)
    .digest();
  return [digest.readInt32BE(0), digest.readInt32BE(4)];
}

export function runWithResolvedPlayer<T>(
  resolved: ResolvedPlayer,
  fn: () => Promise<T>
): Promise<T> {
  return playerContextStorage.run(resolved, fn);
}

export function getActivePlayerContext(): ResolvedPlayer | null {
  return playerContextStorage.getStore() ?? null;
}

/**
 * Returns the active guest playerId when inside a guest request context so PostgreSQL
 * transactions can lock and verify `players.user_id IS NULL` against concurrent moves.
 */
export function getActiveGuestGuardPlayerId(): string | null {
  const ctx = playerContextStorage.getStore();
  return ctx?.kind === "guest" ? ctx.playerId : null;
}

/**
 * Returns the active account identity when inside an account request context so PostgreSQL
 * stores never recreate a player/wallet/match row after concurrent account deletion.
 */
export function getActiveAccountGuard(): {
  readonly playerId: string;
  readonly userId: string;
} | null {
  const ctx = playerContextStorage.getStore();
  return ctx?.kind === "account"
    ? { playerId: ctx.playerId, userId: ctx.userId }
    : null;
}

export function applyIdentityCookies<T>(
  response: NextResponse<T>,
  resolved: {
    readonly setCookies: readonly string[];
    readonly playerTag?: string;
  }
): NextResponse<T> {
  for (const cookie of resolved.setCookies) {
    response.headers.append("set-cookie", cookie);
  }
  if (resolved.playerTag) {
    response.headers.set(PLAYER_TAG_HEADER, resolved.playerTag);
  }
  return response;
}

export function assertMatchingPlayerTag(
  request: Request,
  expectedPlayerTag: string | undefined
): void {
  if (SAFE_METHODS.has(request.method.toUpperCase())) {
    return;
  }
  const sentTag = request.headers.get(PLAYER_TAG_HEADER)?.trim();
  if (!sentTag) {
    // Old tabs without a tag are allowed as before.
    return;
  }
  if (!expectedPlayerTag || sentTag !== expectedPlayerTag) {
    throw new TriviaServiceError(
      409,
      "PLAYER_CHANGED",
      "The active player changed in another tab. Please reload."
    );
  }
}

export async function touchPlayerLastSeenIfStale(
  db: ShoozDb,
  playerId: string,
  lastSeenAt: Date
): Promise<void> {
  if (Date.now() - lastSeenAt.getTime() < LAST_SEEN_TOUCH_INTERVAL_MS) {
    return;
  }
  try {
    await db
      .update(players)
      .set({ lastSeenAt: sql`now()` })
      .where(
        and(
          eq(players.id, playerId),
          lt(players.lastSeenAt, sql`now() - interval '1 day'`)
        )
      );
  } catch (error) {
    logDbError("player last_seen_at touch", error);
  }
}

function getSetCookiesFromHeaders(headers: Headers | undefined): readonly string[] {
  if (!headers) return [];
  if (typeof headers.getSetCookie === "function") {
    return headers.getSetCookie();
  }
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

async function performAccountSessionCheck(
  request: Request
): Promise<AccountSessionCheck> {
  const authState = getAuthConfig();
  if (!authState.enabled) {
    return { accountsEnabled: false, status: "none" };
  }

  const hasSessionCookie = hasBetterAuthSessionCookie(request);
  const hasMarkerCookie = hasSessionMarkerCookie(request);

  if (!hasSessionCookie && !hasMarkerCookie) {
    return { accountsEnabled: true, status: "none" };
  }

  if (!hasSessionCookie && hasMarkerCookie) {
    return { accountsEnabled: true, status: "expired" };
  }

  const auth = getAuthInstance();
  if (!auth) {
    return { accountsEnabled: false, status: "none" };
  }

  try {
    const result = await auth.api.getSession({
      headers: request.headers,
      returnHeaders: true,
    });
    const sessionData = result?.response;
    if (!sessionData?.user?.id || !sessionData?.session?.id) {
      return { accountsEnabled: true, status: "expired" };
    }
    const rawCreatedAt = sessionData.session.createdAt;
    const sessionCreatedAt =
      rawCreatedAt instanceof Date ? rawCreatedAt : new Date(rawCreatedAt);
    return {
      accountsEnabled: true,
      status: "valid",
      userId: sessionData.user.id,
      sessionCreatedAt,
      setCookies: getSetCookiesFromHeaders(result.headers),
    };
  } catch (error) {
    if (isTriviaServiceError(error)) {
      throw error;
    }
    logDbError("auth session lookup", error);
    throw new TriviaServiceError(
      503,
      "DATABASE_UNAVAILABLE",
      "Database is temporarily unavailable."
    );
  }
}

/**
 * Looks up the Better Auth session at most once per Request object.
 */
export function checkAccountSession(
  request: Request
): Promise<AccountSessionCheck> {
  let pending = sessionCheckByRequest.get(request);
  if (!pending) {
    pending = performAccountSessionCheck(request);
    sessionCheckByRequest.set(request, pending);
  }
  return pending;
}

async function lookupAccountPlayer(
  db: ShoozDb,
  userId: string
): Promise<{ readonly id: string; readonly lastSeenAt: Date }> {
  try {
    const [existing] = await db
      .select({ id: players.id, lastSeenAt: players.lastSeenAt })
      .from(players)
      .where(eq(players.userId, userId))
      .limit(1);
    if (!existing) {
      throw new TriviaServiceError(
        409,
        "ACCOUNT_SETUP_NEEDED",
        "Choose how to start your account before playing."
      );
    }
    return existing;
  } catch (error) {
    if (isTriviaServiceError(error)) throw error;
    logDbError("account player lookup", error);
    throw new TriviaServiceError(
      503,
      "DATABASE_UNAVAILABLE",
      "Database is temporarily unavailable."
    );
  }
}

async function lookupAndGuardGuestPlayer(
  db: ShoozDb,
  playerId: string
): Promise<{ readonly lastSeenAt: Date } | null> {
  try {
    const [row] = await db
      .select({ userId: players.userId, lastSeenAt: players.lastSeenAt })
      .from(players)
      .where(eq(players.id, playerId))
      .limit(1);
    if (!row) {
      return null;
    }
    if (row.userId !== null) {
      throw new TriviaServiceError(
        409,
        "GUEST_MOVED",
        "This device's progress has been moved to an account. Please sign in or start a new guest session."
      );
    }
    return { lastSeenAt: row.lastSeenAt };
  } catch (error) {
    if (isTriviaServiceError(error)) throw error;
    logDbError("guest identity lookup", error);
    throw new TriviaServiceError(
      503,
      "DATABASE_UNAVAILABLE",
      "Database is temporarily unavailable."
    );
  }
}

export async function resolvePlayer(
  request: Request,
  options: ResolvePlayerOptions & { readonly requirePlayer: true }
): Promise<RequiredResolvedPlayer>;
export async function resolvePlayer(
  request: Request,
  options?: ResolvePlayerOptions
): Promise<ResolvedPlayer>;
export async function resolvePlayer(
  request: Request,
  options: ResolvePlayerOptions = {}
): Promise<ResolvedPlayer> {
  const sessionCheck = await checkAccountSession(request);

  if (sessionCheck.status === "expired") {
    throw new TriviaServiceError(
      401,
      "SIGN_IN_AGAIN",
      "Your session has expired. Please sign in again."
    );
  }

  if (sessionCheck.status === "valid") {
    const db = getDb();
    if (!db) {
      throw new TriviaServiceError(
        503,
        "DATABASE_UNAVAILABLE",
        "Database is temporarily unavailable."
      );
    }
    const existing = await lookupAccountPlayer(db, sessionCheck.userId);
    const playerTag = computePlayerTag(existing.id);
    assertMatchingPlayerTag(request, playerTag);
    await touchPlayerLastSeenIfStale(db, existing.id, existing.lastSeenAt);
    return {
      kind: "account",
      playerId: existing.id,
      userId: sessionCheck.userId,
      playerTag,
      setCookies: sessionCheck.setCookies,
    };
  }

  const headerId = request.headers.get("x-shooz-client-id");
  const rawCandidate =
    headerId !== null ? headerId : options.fallbackGuestDeviceId;

  if (rawCandidate === undefined || rawCandidate === null) {
    if (options.requirePlayer) {
      throw new TriviaServiceError(
        400,
        "INVALID_CLIENT_ID",
        "A valid device UUID is required in the x-shooz-client-id header."
      );
    }
    assertMatchingPlayerTag(request, undefined);
    return { kind: "anonymous", playerId: undefined, setCookies: [] };
  }

  if (typeof rawCandidate !== "string" || !DEVICE_ID_PATTERN.test(rawCandidate)) {
    throw new TriviaServiceError(
      400,
      "INVALID_CLIENT_ID",
      "A valid device UUID is required in the x-shooz-client-id header."
    );
  }

  const playerId = rawCandidate.toLowerCase();
  const db = getDb();
  let guestLastSeenAt: Date | null = null;
  if (db) {
    const guestRow = await lookupAndGuardGuestPlayer(db, playerId);
    guestLastSeenAt = guestRow?.lastSeenAt ?? null;
  }

  const playerTag = computePlayerTag(playerId);
  assertMatchingPlayerTag(request, playerTag);
  if (db && guestLastSeenAt) {
    await touchPlayerLastSeenIfStale(db, playerId, guestLastSeenAt);
  }

  return {
    kind: "guest",
    playerId,
    playerTag,
    setCookies: [],
  };
}

/** The guest of this browser, also while somebody is signed in. */
export function readGuestDeviceId(request: Request): string | null {
  const fromHeader = request.headers.get("x-shooz-client-id")?.trim();
  if (fromHeader && DEVICE_ID_PATTERN.test(fromHeader)) {
    return fromHeader.toLowerCase();
  }
  const cookies = parseCookieHeader(request.headers.get("cookie"));
  const fromCookie = cookies.get(DEVICE_ID_COOKIE)?.trim();
  if (fromCookie && DEVICE_ID_PATTERN.test(fromCookie)) {
    return fromCookie.toLowerCase();
  }
  return null;
}
