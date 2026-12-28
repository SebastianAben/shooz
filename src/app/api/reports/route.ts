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

export const POST = withSameOrigin(async (request: NextRequest) => {
  try {
    const resolved = await resolvePlayer(request);
    const body = await parseJsonObject(request);

    if (typeof body.matchId !== "string" || body.matchId.trim().length === 0) {
      throw new TriviaServiceError(
        400,
        "INVALID_MATCH_ID",
        "matchId must be a non-empty string."
      );
    }
    if (typeof body.promptId !== "string" || body.promptId.trim().length === 0) {
      throw new TriviaServiceError(
        400,
        "INVALID_PROMPT_ID",
        "promptId must be a non-empty string."
      );
    }
    if (typeof body.answer !== "string" || body.answer.trim().length === 0) {
      throw new TriviaServiceError(
        400,
        "INVALID_ANSWER",
        "answer must be a non-empty string."
      );
    }
    if (body.note !== undefined && typeof body.note !== "string") {
      throw new TriviaServiceError(
        400,
        "INVALID_NOTE",
        "note must be a string."
      );
    }

    await runWithResolvedPlayer(resolved, () =>
      getServerTriviaService().reportMissingAnswer(
        {
          matchId: body.matchId as string,
          promptId: body.promptId as string,
          answer: body.answer as string,
          note: (body.note as string | undefined) ?? "",
        },
        resolved.playerId
      )
    );

    return applyIdentityCookies(jsonNoStore({ ok: true as const }, 201), resolved);
  } catch (error) {
    return handleRouteError(error);
  }
});
