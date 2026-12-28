import type { NextRequest } from "next/server";
import { getDb } from "@/db";
import { applyIdentityCookies, resolvePlayer } from "@/server/identity";
import { markRankedNewsSeen } from "@/server/ranked";
import { withSameOrigin } from "@/server/security";
import { TriviaServiceError, handleRouteError, jsonNoStore, parseJsonObject } from "@/server/trivia";

export const dynamic = "force-dynamic";

/** The player has read how his Ranked weeks ended, up to and including `weekId`. */
export const POST = withSameOrigin(async (request: NextRequest) => {
  try {
    const { weekId } = await parseJsonObject(request);
    if (typeof weekId !== "string" || !/^\d{4}-W\d{2}$/.test(weekId)) {
      throw new TriviaServiceError(400, "INVALID_WEEK", 'weekId must look like "2026-W53".');
    }
    const resolved = await resolvePlayer(request);
    const db = getDb();
    if (resolved.kind !== "account" || !db) {
      throw new TriviaServiceError(403, "RANKED_ACCOUNT_NEEDED", "Sign in with an account to play Ranked.");
    }
    await markRankedNewsSeen(db, resolved.playerId, weekId);
    return applyIdentityCookies(jsonNoStore({ ok: true as const }), resolved);
  } catch (error) {
    return handleRouteError(error);
  }
});
