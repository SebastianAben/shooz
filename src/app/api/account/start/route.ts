import type { NextRequest } from "next/server";
import type { AccountStartChoice } from "@/contracts/account";
import { DEVICE_ID_COOKIE } from "@/contracts/gacha";
import { getDb } from "@/db";
import { getAuthConfig } from "@/server/auth";
import {
  applyIdentityCookies,
  checkAccountSession,
  readGuestDeviceId,
  startAccountInDb,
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
        "Sign in to finish setting up your account."
      );
    }

    const body = await parseJsonObject(request);
    if (body.choice !== "bring" && body.choice !== "fresh") {
      throw new TriviaServiceError(
        400,
        "INVALID_CHOICE",
        'choice must be "bring" or "fresh".'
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

    const result = await startAccountInDb(db, {
      userId: check.userId,
      choice: body.choice as AccountStartChoice,
      displayName: body.displayName as string,
      guestId: readGuestDeviceId(request),
    });

    const response = jsonNoStore(
      {
        ok: true as const,
        choice: result.choice,
        displayName: result.displayName,
      },
      200
    );

    if (result.choice === "bring") {
      response.cookies.set(DEVICE_ID_COOKIE, "", {
        maxAge: 0,
        path: "/",
        sameSite: "lax",
        secure: isHttpsRequest(request),
        httpOnly: false,
      });
    }

    return applyIdentityCookies(response, {
      setCookies: check.setCookies,
      playerTag: result.playerTag,
    });
  } catch (error) {
    return handleRouteError(error);
  }
});
