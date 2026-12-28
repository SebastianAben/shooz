import type { NextRequest } from "next/server";
import { PLAYER_TAG_HEADER } from "@/contracts/account";
import { getDb } from "@/db";
import { buildClearSessionCookieHeaders, getAuthConfig } from "@/server/auth";
import {
  RECENT_SIGN_IN_WINDOW_MS,
  checkAccountSession,
  deleteAccountInDb,
} from "@/server/identity";
import { isHttpsRequest, withSameOrigin } from "@/server/security";
import {
  TriviaServiceError,
  handleRouteError,
  jsonNoStore,
  parseJsonObject,
} from "@/server/trivia";

export const dynamic = "force-dynamic";

export const POST = withSameOrigin(async (request: NextRequest) => {
  try {
    const authState = getAuthConfig();
    if (!authState.enabled) {
      throw new TriviaServiceError(
        503,
        "ACCOUNTS_OFF",
        "Accounts are not enabled on this server."
      );
    }

    const check = await checkAccountSession(request);
    if (check.status !== "valid") {
      throw new TriviaServiceError(
        401,
        "SIGN_IN_AGAIN",
        "Sign in to delete your account."
      );
    }

    // Use the original login timestamp (session.createdAt), not sliding renewal time.
    if (Date.now() - check.sessionCreatedAt.getTime() > RECENT_SIGN_IN_WINDOW_MS) {
      throw new TriviaServiceError(
        403,
        "RECENT_SIGN_IN_NEEDED",
        "Please sign in again before deleting your account."
      );
    }

    const body = await parseJsonObject(request, { optional: true });
    const db = getDb(authState.config.databaseUrl);
    if (!db) {
      throw new TriviaServiceError(
        503,
        "DATABASE_UNAVAILABLE",
        "Database is temporarily unavailable."
      );
    }

    await deleteAccountInDb(db, {
      userId: check.userId,
      displayName: body.displayName,
      sentPlayerTag: request.headers.get(PLAYER_TAG_HEADER)?.trim() || null,
    });

    const response = jsonNoStore({ ok: true as const }, 200);
    for (const cookie of buildClearSessionCookieHeaders(
      isHttpsRequest(request)
    )) {
      response.headers.append("set-cookie", cookie);
    }
    return response;
  } catch (error) {
    return handleRouteError(error);
  }
});
