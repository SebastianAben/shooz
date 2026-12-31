import type { NextRequest } from "next/server";
import { getDb } from "@/db";
import {
  applyIdentityCookies,
  loadAccountProfile,
  resolvePlayer,
  runWithResolvedPlayer,
} from "@/server/identity";
import { limitRequests } from "@/server/security";
import { TriviaServiceError, getServerTriviaService, handleRouteError, jsonNoStore } from "@/server/trivia";

export const dynamic = "force-dynamic";

/** The signed-in player's own numbers. There is no way to ask for somebody else's. */
export async function GET(request: NextRequest) {
  try {
    // Reading can also close a match and pay it.
    limitRequests(request, "write");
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
    // Closes a Ranked match that ran out of time, so the numbers below are the real ones.
    await runWithResolvedPlayer(resolved, () => getServerTriviaService().getRankedStatus(resolved.playerId));
    return applyIdentityCookies(
      jsonNoStore(await loadAccountProfile(db, resolved.playerId)),
      resolved
    );
  } catch (error) {
    return handleRouteError(error);
  }
}
