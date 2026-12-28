import { eq } from "drizzle-orm";
import type { NextRequest } from "next/server";
import { authSessions, getDb, logDbError } from "@/db";
import { buildClearSessionCookieHeaders, getAuthConfig } from "@/server/auth";
import { checkAccountSession } from "@/server/identity";
import { isHttpsRequest, withSameOrigin } from "@/server/security";
import { TriviaServiceError, handleRouteError, jsonNoStore } from "@/server/trivia";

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
        "Sign in to sign out of all sessions."
      );
    }

    const db = getDb(authState.config.databaseUrl);
    if (!db) {
      throw new TriviaServiceError(
        503,
        "DATABASE_UNAVAILABLE",
        "Database is temporarily unavailable."
      );
    }

    try {
      await db
        .delete(authSessions)
        .where(eq(authSessions.userId, check.userId));
    } catch (error) {
      logDbError("sign-out-everywhere", error);
      throw new TriviaServiceError(
        503,
        "DATABASE_UNAVAILABLE",
        "Database is temporarily unavailable."
      );
    }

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
