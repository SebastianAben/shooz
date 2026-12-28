import type { NextRequest } from "next/server";
import { getDb } from "@/db";
import {
  applyIdentityCookies,
  loadDailyStreak,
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
    const db = getDb();
    const streak =
      db && resolved.playerId ? await loadDailyStreak(db, resolved.playerId) : undefined;
    return applyIdentityCookies(
      jsonNoStore(streak ? { ...status, streak } : status),
      resolved
    );
  } catch (error) {
    return handleRouteError(error);
  }
}
