import type { NextRequest } from "next/server";
import type { WalletDevAction } from "@/contracts/gacha";
import {
  applyIdentityCookies,
  resolvePlayer,
  runWithResolvedPlayer,
} from "@/server/identity";
import { withSameOrigin } from "@/server/security";
import {
  TriviaServiceError,
  handleRouteError,
  jsonNoStore,
  parseJsonObject,
} from "@/server/trivia";
import { getServerWalletService } from "@/server/wallet";

export const dynamic = "force-dynamic";

const DEV_ACTIONS = new Set<string>(["unlock_all", "add_coins", "reset"]);

export const POST = withSameOrigin(async (request: NextRequest) => {
  try {
    if (
      process.env.NODE_ENV === "production" &&
      process.env.SHOOZ_DEV_TOOLS !== "1"
    ) {
      throw new TriviaServiceError(404, "NOT_FOUND", "Not found.");
    }

    const resolved = await resolvePlayer(request, { requirePlayer: true });
    const body = await parseJsonObject(request);

    if (typeof body.action !== "string" || !DEV_ACTIONS.has(body.action)) {
      throw new TriviaServiceError(
        400,
        "INVALID_DEV_ACTION",
        'action must be "unlock_all", "add_coins", or "reset".'
      );
    }

    const result = await runWithResolvedPlayer(resolved, () =>
      getServerWalletService().runDevActionResponse(
        resolved.playerId,
        body.action as WalletDevAction
      )
    );
    return applyIdentityCookies(jsonNoStore(result, 200), resolved);
  } catch (error) {
    return handleRouteError(error);
  }
});
