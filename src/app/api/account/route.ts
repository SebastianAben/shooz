import type { NextRequest } from "next/server";
import { applyIdentityCookies, checkAccountSession } from "@/server/identity";
import { TriviaServiceError, handleRouteError, jsonNoStore } from "@/server/trivia";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  try {
    const check = await checkAccountSession(request);
    if (!check.accountsEnabled) {
      return jsonNoStore(
        { accountsEnabled: false, signedIn: false },
        200
      );
    }
    if (check.status === "expired") {
      throw new TriviaServiceError(
        401,
        "SIGN_IN_AGAIN",
        "Your session has expired. Please sign in again."
      );
    }
    if (check.status === "valid") {
      return applyIdentityCookies(
        jsonNoStore({ accountsEnabled: true, signedIn: true }, 200),
        check
      );
    }
    return jsonNoStore(
      { accountsEnabled: true, signedIn: false },
      200
    );
  } catch (error) {
    return handleRouteError(error);
  }
}
