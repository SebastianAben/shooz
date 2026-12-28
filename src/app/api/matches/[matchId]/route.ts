import type { NextRequest } from "next/server";
import {
  applyIdentityCookies,
  resolvePlayer,
  runWithResolvedPlayer,
} from "@/server/identity";
import {
  TriviaServiceError,
  getServerTriviaService,
  handleRouteError,
  jsonNoStore,
} from "@/server/trivia";

export const dynamic = "force-dynamic";

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ matchId: string }> }
) {
  try {
    const { matchId } = await context.params;
    const trimmedId = matchId.trim();
    if (trimmedId.length === 0) {
      throw new TriviaServiceError(
        400,
        "INVALID_MATCH_ID",
        "matchId is required."
      );
    }

    const resolved = await resolvePlayer(request);
    const state = await runWithResolvedPlayer(resolved, () =>
      getServerTriviaService().getMatchPublicState(trimmedId, resolved.playerId)
    );
    if (!state) {
      throw new TriviaServiceError(
        404,
        "MATCH_NOT_FOUND",
        `Match "${trimmedId}" was not found.`
      );
    }

    return applyIdentityCookies(jsonNoStore(state, 200), resolved);
  } catch (error) {
    return handleRouteError(error);
  }
}
