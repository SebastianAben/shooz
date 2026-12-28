import type { NextRequest } from "next/server";
import { LEADERBOARD_IDS, LEADERBOARD_RULES, RANKINGS_OFF, type LeaderboardId } from "@/contracts/leaderboards";
import { getDb } from "@/db";
import { applyIdentityCookies, resolvePlayer } from "@/server/identity";
import { loadLeaderboardPage } from "@/server/leaderboards";
import { TriviaServiceError, handleRouteError, jsonNoStore } from "@/server/trivia";

export const dynamic = "force-dynamic";

function isLeaderboardId(value: string): value is LeaderboardId {
  return (LEADERBOARD_IDS as readonly string[]).includes(value);
}

/** Everybody may read the rankings. The day and the week are the server's. */
export async function GET(
  request: NextRequest,
  context: { params: Promise<{ board: string }> }
) {
  try {
    const { board } = await context.params;
    if (!isLeaderboardId(board)) {
      throw new TriviaServiceError(404, "BOARD_NOT_FOUND", "This ranking does not exist.");
    }
    const offset = Number(request.nextUrl.searchParams.get("offset") ?? 0);
    if (!Number.isInteger(offset) || offset < 0 || offset >= LEADERBOARD_RULES.maxPlaces) {
      throw new TriviaServiceError(
        400,
        "INVALID_OFFSET",
        `offset must be an integer from 0 to ${LEADERBOARD_RULES.maxPlaces - 1}.`
      );
    }
    const db = getDb();
    if (!db) {
      throw new TriviaServiceError(503, RANKINGS_OFF, "Rankings are offline right now.");
    }
    const resolved = await resolvePlayer(request);
    const page = await loadLeaderboardPage(db, {
      board,
      offset,
      viewerId: resolved.kind === "account" ? resolved.playerId : null,
    });
    return applyIdentityCookies(jsonNoStore(page), resolved);
  } catch (error) {
    return handleRouteError(error);
  }
}
