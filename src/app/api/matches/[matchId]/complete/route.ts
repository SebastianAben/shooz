import type { NextRequest } from "next/server";
import {
  applyIdentityCookies,
  resolvePlayer,
  runWithResolvedPlayer,
} from "@/server/identity";
import { withSameOrigin } from "@/server/security";
import {
  TriviaServiceError,
  getServerTriviaService,
  handleRouteError,
  jsonNoStore,
  parseJsonObject,
} from "@/server/trivia";

export const dynamic = "force-dynamic";

export const POST = withSameOrigin(
  async (
    request: NextRequest,
    context: { params: Promise<{ matchId: string }> }
  ) => {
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
      const { forfeit } = await parseJsonObject(request, { optional: true });
      if (forfeit !== undefined && typeof forfeit !== "boolean") {
        throw new TriviaServiceError(
          400,
          "INVALID_FORFEIT",
          "forfeit must be a boolean."
        );
      }

      const completed = await runWithResolvedPlayer(resolved, () =>
        getServerTriviaService().completeMatch(
          trimmedId,
          { forfeit },
          resolved.playerId
        )
      );
      return applyIdentityCookies(jsonNoStore(completed, 200), resolved);
    } catch (error) {
      return handleRouteError(error);
    }
  }
);
