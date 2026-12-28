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
      const resumed = await runWithResolvedPlayer(resolved, () =>
        getServerTriviaService().resumeMatch(trimmedId, resolved.playerId)
      );
      return applyIdentityCookies(jsonNoStore(resumed, 200), resolved);
    } catch (error) {
      return handleRouteError(error);
    }
  }
);
