import type { NextRequest } from "next/server";
import { getDb } from "@/db";
import {
  applyIdentityCookies,
  loadAccountProfile,
  resolvePlayer,
} from "@/server/identity";
import { TriviaServiceError, handleRouteError, jsonNoStore } from "@/server/trivia";

export const dynamic = "force-dynamic";

/** The signed-in player's own numbers. There is no way to ask for somebody else's. */
export async function GET(request: NextRequest) {
  try {
    const resolved = await resolvePlayer(request, { requirePlayer: true });
    if (resolved.kind !== "account") {
      throw new TriviaServiceError(
        401,
        "SIGN_IN_NEEDED",
        "Sign in to see your profile."
      );
    }
    const db = getDb();
    if (!db) {
      throw new TriviaServiceError(
        503,
        "DATABASE_UNAVAILABLE",
        "Database is temporarily unavailable."
      );
    }
    return applyIdentityCookies(
      jsonNoStore(await loadAccountProfile(db, resolved.playerId)),
      resolved
    );
  } catch (error) {
    return handleRouteError(error);
  }
}
