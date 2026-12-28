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
      const { fromPromptIndex } = await parseJsonObject(request, {
        optional: true,
      });
      if (
        fromPromptIndex !== undefined &&
        (typeof fromPromptIndex !== "number" ||
          !Number.isInteger(fromPromptIndex) ||
          fromPromptIndex < 0)
      ) {
        throw new TriviaServiceError(
          400,
          "INVALID_PROMPT_INDEX",
          "fromPromptIndex must be a non-negative integer."
        );
      }

      const advanced = await runWithResolvedPlayer(resolved, () =>
        getServerTriviaService().advancePrompt(
          trimmedId,
          resolved.playerId,
          fromPromptIndex !== undefined ? { fromPromptIndex } : undefined
        )
      );
      return applyIdentityCookies(jsonNoStore(advanced, 200), resolved);
    } catch (error) {
      return handleRouteError(error);
    }
  }
);
