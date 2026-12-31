import type { NextRequest } from "next/server";
import { THEME_IDS, type ThemeId } from "@/contracts/game";
import {
  applyIdentityCookies,
  resolvePlayer,
  runWithResolvedPlayer,
} from "@/server/identity";
import { limitRequests, withSameOrigin } from "@/server/security";
import {
  TriviaServiceError,
  getServerTriviaService,
  handleRouteError,
  isGameMode,
  jsonNoStore,
  parseJsonObject,
} from "@/server/trivia";

export const dynamic = "force-dynamic";

const THEME_SET = new Set<string>(THEME_IDS);

export async function GET(request: NextRequest) {
  try {
    const limitParam = request.nextUrl.searchParams.get("limit");
    let limit = 5;
    if (limitParam !== null && limitParam.trim().length > 0) {
      const parsed = Number(limitParam);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 50) {
        throw new TriviaServiceError(
          400,
          "INVALID_LIMIT",
          "limit must be an integer between 0 and 50."
        );
      }
      limit = parsed;
    }

    const resolved = await resolvePlayer(request);
    const matches = await runWithResolvedPlayer(resolved, () =>
      getServerTriviaService().listRecentMatches(limit, resolved.playerId)
    );
    return applyIdentityCookies(jsonNoStore({ matches }, 200), resolved);
  } catch (error) {
    return handleRouteError(error);
  }
}

export const POST = withSameOrigin(async (request: NextRequest) => {
  try {
    limitRequests(request, "match");
    const body = await parseJsonObject(request);

    if (!isGameMode(body.mode)) {
      throw new TriviaServiceError(
        400,
        "INVALID_MODE",
        'mode must be one of "daily", "casual", or "ranked".'
      );
    }
    const mode = body.mode;

    let theme: ThemeId | undefined;
    if (body.theme !== undefined) {
      if (typeof body.theme !== "string" || !THEME_SET.has(body.theme)) {
        throw new TriviaServiceError(
          400,
          "INVALID_THEME",
          'theme must be "matchday" or "christmas".'
        );
      }
      theme = body.theme as ThemeId;
    }

    let equippedSkinId: string | null | undefined;
    if (body.equippedSkinId !== undefined) {
      if (
        body.equippedSkinId !== null &&
        (typeof body.equippedSkinId !== "string" ||
          body.equippedSkinId.length === 0 ||
          body.equippedSkinId.length > 64 ||
          /[^a-zA-Z0-9_-]/.test(body.equippedSkinId))
      ) {
        throw new TriviaServiceError(
          400,
          "INVALID_SKIN_ID",
          "equippedSkinId must be null or a 1–64 character ID using letters, digits, underscores, or hyphens."
        );
      }
      equippedSkinId = body.equippedSkinId;
    }

    let dailyDateUtc: string | null | undefined;
    if (body.dailyDateUtc !== undefined) {
      if (
        body.dailyDateUtc !== null &&
        typeof body.dailyDateUtc !== "string"
      ) {
        throw new TriviaServiceError(
          400,
          "INVALID_DAILY_DATE",
          "dailyDateUtc must be a YYYY-MM-DD string or null."
        );
      }
      dailyDateUtc = body.dailyDateUtc;
    }

    const { clientDailyDateUtc, clientId, recentPromptIds } = body;
    if (clientDailyDateUtc != null && typeof clientDailyDateUtc !== "string") {
      throw new TriviaServiceError(
        400,
        "INVALID_DAILY_DATE",
        "clientDailyDateUtc must be a YYYY-MM-DD string."
      );
    }
    if (
      body.mode === "casual" &&
      recentPromptIds !== undefined &&
      (!Array.isArray(recentPromptIds) ||
        !recentPromptIds.every((id) => typeof id === "string"))
    ) {
      throw new TriviaServiceError(
        400,
        "INVALID_RECENT_PROMPTS",
        "recentPromptIds must be an array of prompt IDs."
      );
    }

    let packId: string | undefined;
    if (body.packId !== undefined) {
      if (typeof body.packId !== "string") {
        throw new TriviaServiceError(
          400,
          "INVALID_PACK_ID",
          "packId must be a string."
        );
      }
      packId = body.packId;
    }

    // Legacy tabs may send clientId in the body; header wins and accounts ignore both.
    const fallbackGuestDeviceId =
      body.mode === "daily" &&
      typeof clientId === "string" &&
      clientId.trim() === ""
        ? undefined
        : clientId;
    const resolved = await resolvePlayer(request, { fallbackGuestDeviceId });

    if (mode === "ranked" && resolved.kind !== "account") {
      throw new TriviaServiceError(
        403,
        "RANKED_ACCOUNT_NEEDED",
        "Sign in with an account to play Ranked."
      );
    }

    const created = await runWithResolvedPlayer(resolved, () =>
      getServerTriviaService().createMatch({
        mode,
        theme,
        equippedSkinId,
        dailyDateUtc,
        clientDailyDateUtc,
        clientId: resolved.playerId,
        callerKind: resolved.kind,
        recentPromptIds:
          mode === "casual" && Array.isArray(recentPromptIds)
            ? recentPromptIds
            : undefined,
        packId: mode === "ranked" ? undefined : packId,
      })
    );

    return applyIdentityCookies(jsonNoStore(created, 201), resolved);
  } catch (error) {
    return handleRouteError(error);
  }
});
