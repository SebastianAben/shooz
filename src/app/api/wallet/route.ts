import type { NextRequest } from "next/server";
import { DEVICE_ID_COOKIE } from "@/contracts/gacha";
import {
  applyIdentityCookies,
  resolvePlayer,
  runWithResolvedPlayer,
} from "@/server/identity";
import { isHttpsRequest, limitRequests } from "@/server/security";
import {
  getServerTriviaService,
  getSharedLocalTriviaStore,
  handleRouteError,
  jsonNoStore,
} from "@/server/trivia";
import {
  getServerWalletService,
  isDefaultServerWalletService,
} from "@/server/wallet";

export const dynamic = "force-dynamic";

const DEVICE_COOKIE_MAX_AGE_SECONDS = 400 * 24 * 60 * 60;

export async function GET(request: NextRequest) {
  try {
    // Reading can also close a match and pay it.
    limitRequests(request, "write");
    const resolved = await resolvePlayer(request, { requirePlayer: true });
    return await runWithResolvedPlayer(resolved, async () => {
      const walletService = getServerWalletService();
      if (isDefaultServerWalletService(walletService)) {
        walletService.attachPendingCoinsSource(getSharedLocalTriviaStore());
        await getServerTriviaService().settlePlayedMatches(resolved.playerId);
      }

      const response = jsonNoStore(
        await walletService.getWalletResponse(resolved.playerId),
        200
      );
      if (resolved.kind === "guest") {
        response.cookies.set(DEVICE_ID_COOKIE, resolved.playerId, {
          maxAge: DEVICE_COOKIE_MAX_AGE_SECONDS,
          path: "/",
          sameSite: "lax",
          secure: isHttpsRequest(request),
          // Browser JS reads this cookie back if localStorage is cleared by Safari ITP.
          httpOnly: false,
        });
      }
      return applyIdentityCookies(response, resolved);
    });
  } catch (error) {
    return handleRouteError(error);
  }
}
