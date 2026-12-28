import type { NextRequest } from "next/server";
import { getDb } from "@/db";
import { getAuthConfig } from "@/server/auth";
import {
  applyIdentityCookies,
  changeDisplayNameInDb,
  checkAccountSession,
  resolvePlayer,
} from "@/server/identity";
import { withSameOrigin } from "@/server/security";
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
        "Sign in to change your display name."
      );
    }

    const resolved = await resolvePlayer(request, { requirePlayer: true });
    if (resolved.kind !== "account") {
      throw new TriviaServiceError(
        401,
        "SIGN_IN_AGAIN",
        "Sign in to change your display name."
      );
    }

    const body = await parseJsonObject(request);
    const db = getDb(authState.config.databaseUrl);
    if (!db) {
      throw new TriviaServiceError(
        503,
        "DATABASE_UNAVAILABLE",
        "Database is temporarily unavailable."
      );
    }

    const updated = await changeDisplayNameInDb(db, {
      playerId: resolved.playerId,
      userId: resolved.userId,
      displayName: body.displayName as string,
    });

    return applyIdentityCookies(
      jsonNoStore(
        {
          ok: true as const,
          displayName: updated.displayName,
          nextNameChangeAtIso: updated.nextNameChangeAtIso,
        },
        200
      ),
      resolved
    );
  } catch (error) {
    return handleRouteError(error);
  }
});
