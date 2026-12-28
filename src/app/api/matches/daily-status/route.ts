import type { NextRequest } from "next/server";
import {
  applyIdentityCookies,
  resolvePlayer,
  runWithResolvedPlayer,
} from "@/server/identity";
import { getServerTriviaService, handleRouteError, jsonNoStore } from "@/server/trivia";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  try {
    const resolved = await resolvePlayer(request);
    const status = await runWithResolvedPlayer(resolved, () =>
      getServerTriviaService().getDailyStatus(resolved.playerId)
    );
    return applyIdentityCookies(jsonNoStore(status), resolved);
  } catch (error) {
    return handleRouteError(error);
  }
}
