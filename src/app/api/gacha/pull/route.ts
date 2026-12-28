import type { NextRequest } from "next/server";
import type { GachaPayment } from "@/contracts/gacha";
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

    if (typeof body.bannerId !== "string" || !ID_PATTERN.test(body.bannerId)) {
      throw new TriviaServiceError(
        400,
        "INVALID_BANNER_ID",
        "bannerId must be a valid banner ID."
      );
    }

    if (body.count !== 1 && body.count !== 10) {
      throw new TriviaServiceError(
        400,
        "INVALID_PULL_COUNT",
        "count must be 1 or 10."
      );
    }

    if (body.payWith !== "shooz_coins" && body.payWith !== "gacha_tickets") {
      throw new TriviaServiceError(
        400,
        "INVALID_PAYMENT",
        'payWith must be "shooz_coins" or "gacha_tickets".'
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
      getServerWalletService().pull(resolved.playerId, {
        bannerId: body.bannerId as string,
        count: body.count as 1 | 10,
        payWith: body.payWith as GachaPayment,
        requestId: body.requestId as string,
      })
    );
    return applyIdentityCookies(jsonNoStore(result, 200), resolved);
  } catch (error) {
    return handleRouteError(error);
  }
});
