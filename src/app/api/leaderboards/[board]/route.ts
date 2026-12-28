import type { NextRequest } from "next/server";
import { LEADERBOARD_IDS, LEADERBOARD_RULES, RANKINGS_OFF, type LeaderboardId } from "@/contracts/leaderboards";
import { getDb } from "@/db";
import { applyIdentityCookies, resolvePlayer, type ResolvedPlayer } from "@/server/identity";
import { loadAnonymousLeaderboardPage, loadLeaderboardPage } from "@/server/leaderboards";
import { TriviaServiceError, handleRouteError, isTriviaServiceError, jsonNoStore } from "@/server/trivia";

export const dynamic = "force-dynamic";

const ANONYMOUS: ResolvedPlayer = { kind: "anonymous", playerId: undefined, setCookies: [] };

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
    if (!Number.isInteger(offset) || offset < 0 || offset >= LEADERBOARD_RULES.maxPlaces || offset % LEADERBOARD_RULES.pageSize !== 0) {
      throw new TriviaServiceError(
        400,
        "INVALID_OFFSET",
        `offset must be a multiple of ${LEADERBOARD_RULES.pageSize} below ${LEADERBOARD_RULES.maxPlaces}.`
      );
    }
    const db = getDb();
    if (!db) {
      throw new TriviaServiceError(503, RANKINGS_OFF, "Rankings are offline right now.");
    }
    const resolved = await resolvePlayer(request).catch((error: unknown) => {
      // The rankings are public. Who the reader is only decides whether a row is marked as his.
      if (isTriviaServiceError(error) && error.statusCode < 500) return ANONYMOUS;
      throw error;
    });
    const page =
      resolved.kind === "account"
        ? await loadLeaderboardPage(db, { board, offset, viewerId: resolved.playerId })
        : await loadAnonymousLeaderboardPage(db, board, offset);
    return applyIdentityCookies(jsonNoStore(page), resolved);
  } catch (error) {
    return handleRouteError(error);
  }
}
