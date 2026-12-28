import type { NextRequest } from "next/server";
import { DEVICE_ID_PATTERN } from "@/contracts/repositories";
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

const ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

export const POST = withSameOrigin(async (request: NextRequest) => {
  try {
    const resolved = await resolvePlayer(request, { requirePlayer: true });
    const body = await parseJsonObject(request);

    if (typeof body.skinId !== "string" || !ID_PATTERN.test(body.skinId)) {
      throw new TriviaServiceError(
        400,
        "INVALID_SKIN_ID",
        "skinId must be a 1–64 character ID using letters, digits, underscores, or hyphens."
      );
    }

    if (
      typeof body.requestId !== "string" ||
      !DEVICE_ID_PATTERN.test(body.requestId)
    ) {
      throw new TriviaServiceError(
        400,
        "INVALID_REQUEST_ID",
        "requestId must be a valid UUID."
      );
    }

    const result = await runWithResolvedPlayer(resolved, () =>
      getServerWalletService().buyWithShardsResponse(resolved.playerId, {
        skinId: body.skinId as string,
        requestId: body.requestId as string,
      })
    );
    return applyIdentityCookies(jsonNoStore(result, 200), resolved);
  } catch (error) {
    return handleRouteError(error);
  }
});
