import type { NextRequest } from "next/server";
import type { RankedStatus } from "@/contracts/ranked";
import { getDb } from "@/db";
import { getAuthConfig } from "@/server/auth";
import {
  applyIdentityCookies,
  checkAccountSession,
  resolvePlayer,
  runWithResolvedPlayer,
  type ResolvedPlayer,
} from "@/server/identity";
import { limitRequests } from "@/server/security";
import { loadRankedNews } from "@/server/ranked";
import {
  getServerTriviaService,
  handleRouteError,
  isTriviaServiceError,
  jsonNoStore,
} from "@/server/trivia";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  try {
    // Reading can also close a match and pay it.
    limitRequests(request, "write");
    if (!getAuthConfig().enabled) {
      const resolved = await resolvePlayer(request).catch(() => null);
      const response = jsonNoStore<RankedStatus>(
        { open: false, reason: "accounts_off" },
        200
      );
      return resolved ? applyIdentityCookies(response, resolved) : response;
    }

    let resolved: ResolvedPlayer;
    try {
      resolved = await resolvePlayer(request);
    } catch (error) {
      if (isTriviaServiceError(error) && error.code === "ACCOUNT_SETUP_NEEDED") {
        const session = await checkAccountSession(request);
        return applyIdentityCookies(
          jsonNoStore<RankedStatus>({ open: false, reason: "account_setup" }, 200),
          {
            setCookies: session.status === "valid" ? session.setCookies : [],
          }
        );
      }
      throw error;
    }

    if (resolved.kind !== "account") {
      return applyIdentityCookies(
        jsonNoStore<RankedStatus>({ open: false, reason: "sign_in" }, 200),
        resolved
      );
    }

    const status = await runWithResolvedPlayer(resolved, () =>
      getServerTriviaService().getRankedStatus(resolved.playerId)
    );
    const db = getDb();
    const answer: RankedStatus =
      status.open && db ? { ...status, news: await loadRankedNews(db, resolved.playerId) } : status;
    return applyIdentityCookies(jsonNoStore<RankedStatus>(answer, 200), resolved);
  } catch (error) {
    return handleRouteError(error);
  }
}
