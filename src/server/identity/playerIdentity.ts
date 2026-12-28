import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { NextResponse } from "next/server";
import { DEVICE_ID_PATTERN } from "@/contracts/repositories";
import { getDb, logDbError, players, type FootballKrillionDb } from "@/db";
import {
  getAuthConfig,
  getAuthInstance,
  hasBetterAuthSessionCookie,
  hasSessionMarkerCookie,
} from "@/server/auth";
import { TriviaServiceError, isTriviaServiceError } from "@/server/wallet/serviceError";

export type ResolvedPlayer =
  | {
      readonly kind: "account";
      readonly playerId: string;
      readonly userId: string;
      readonly setCookies: readonly string[];
    }
  | {
      readonly kind: "guest";
      readonly playerId: string;
      readonly setCookies: readonly [];
    }
  | {
      readonly kind: "anonymous";
      readonly playerId: undefined;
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
      readonly setCookies: readonly string[];
    };

const sessionCheckByRequest = new WeakMap<
  Request,
  Promise<AccountSessionCheck>
>();

const playerContextStorage = new AsyncLocalStorage<ResolvedPlayer>();

export function runWithResolvedPlayer<T>(
  resolved: ResolvedPlayer,
  fn: () => Promise<T>
): Promise<T> {
  return playerContextStorage.run(resolved, fn);
}

/**
 * Returns the active guest playerId when inside a guest request context so PostgreSQL
 * transactions can lock and verify `players.user_id IS NULL` against concurrent moves.
 */
export function getActiveGuestGuardPlayerId(): string | null {
  const ctx = playerContextStorage.getStore();
  return ctx?.kind === "guest" ? ctx.playerId : null;
}

export function applyIdentityCookies<T>(
  response: NextResponse<T>,
  resolved: { readonly setCookies: readonly string[] }
): NextResponse<T> {
  for (const cookie of resolved.setCookies) {
    response.headers.append("set-cookie", cookie);
  }
  return response;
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
    return {
      accountsEnabled: true,
      status: "valid",
      userId: sessionData.user.id,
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

async function ensureAccountPlayerId(
  db: FootballKrillionDb,
  userId: string
): Promise<string> {
  try {
    const [existing] = await db
      .select({ id: players.id })
      .from(players)
      .where(eq(players.userId, userId))
      .limit(1);
    if (existing) {
      return existing.id;
    }

    const candidateId = randomUUID().toLowerCase();
    const [inserted] = await db
      .insert(players)
      .values({ id: candidateId, userId })
      .onConflictDoNothing({ target: players.userId })
      .returning({ id: players.id });
    if (inserted) {
      return inserted.id;
    }

    const [winner] = await db
      .select({ id: players.id })
      .from(players)
      .where(eq(players.userId, userId))
      .limit(1);
    if (winner) {
      return winner.id;
    }
  } catch (error) {
    if (isTriviaServiceError(error)) throw error;
    logDbError("account player lookup", error);
    throw new TriviaServiceError(
      503,
      "DATABASE_UNAVAILABLE",
      "Database is temporarily unavailable."
    );
  }

  throw new TriviaServiceError(
    503,
    "DATABASE_UNAVAILABLE",
    "Database is temporarily unavailable."
  );
}

async function assertGuestDeviceNotMoved(
  db: FootballKrillionDb,
  playerId: string
): Promise<void> {
  try {
    const [row] = await db
      .select({ userId: players.userId })
      .from(players)
      .where(eq(players.id, playerId))
      .limit(1);
    if (row && row.userId !== null) {
      throw new TriviaServiceError(
        409,
        "GUEST_MOVED",
        "This device's progress has been moved to an account. Please sign in or start a new guest session."
      );
    }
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
    const playerId = await ensureAccountPlayerId(db, sessionCheck.userId);
    return {
      kind: "account",
      playerId,
      userId: sessionCheck.userId,
      setCookies: sessionCheck.setCookies,
    };
  }

  const headerId = request.headers.get("x-fk-client-id");
  const rawCandidate =
    headerId !== null ? headerId : options.fallbackGuestDeviceId;

  if (rawCandidate === undefined || rawCandidate === null) {
    if (options.requirePlayer) {
      throw new TriviaServiceError(
        400,
        "INVALID_CLIENT_ID",
        "A valid device UUID is required in the x-fk-client-id header."
      );
    }
    return { kind: "anonymous", playerId: undefined, setCookies: [] };
  }

  if (typeof rawCandidate !== "string" || !DEVICE_ID_PATTERN.test(rawCandidate)) {
    throw new TriviaServiceError(
      400,
      "INVALID_CLIENT_ID",
      "A valid device UUID is required in the x-fk-client-id header."
    );
  }

  const playerId = rawCandidate.toLowerCase();
  const db = getDb();
  if (db) {
    await assertGuestDeviceNotMoved(db, playerId);
  }

  return {
    kind: "guest",
    playerId,
    setCookies: [],
  };
}
