import { eq } from "drizzle-orm";
import type { NextRequest } from "next/server";
import { getDb, players } from "@/db";
import {
  applyIdentityCookies,
  checkAccountSession,
  computePlayerTag,
  getSignedInAccountStatus,
  readGuestDeviceId,
} from "@/server/identity";
import { TriviaServiceError, handleRouteError, jsonNoStore } from "@/server/trivia";

export const dynamic = "force-dynamic";

async function resolveOptionalGuestTag(
  guestId: string | null
): Promise<string | undefined> {
  if (!guestId) return undefined;
  const db = getDb();
  if (!db) {
    return computePlayerTag(guestId);
  }
  try {
    const [row] = await db
      .select({ userId: players.userId })
      .from(players)
      .where(eq(players.id, guestId))
      .limit(1);
    if (row && row.userId !== null) {
      return undefined;
    }
    return computePlayerTag(guestId);
  } catch {
    return undefined;
  }
}

export async function GET(request: NextRequest) {
  try {
    const check = await checkAccountSession(request);
    const guestId = readGuestDeviceId(request);

    if (!check.accountsEnabled) {
      const playerTag = await resolveOptionalGuestTag(guestId);
      return applyIdentityCookies(
        jsonNoStore({ accountsEnabled: false, signedIn: false }, 200),
        { setCookies: [], playerTag }
      );
    }

    if (check.status === "expired") {
      throw new TriviaServiceError(
        401,
        "SIGN_IN_AGAIN",
        "Your session has expired. Please sign in again."
      );
    }

    if (check.status === "valid") {
      const db = getDb();
      if (!db) {
        throw new TriviaServiceError(
          503,
          "DATABASE_UNAVAILABLE",
          "Database is temporarily unavailable."
        );
      }
      const { status, playerTag } = await getSignedInAccountStatus(
        db,
        check.userId,
        guestId
      );
      return applyIdentityCookies(jsonNoStore(status, 200), {
        setCookies: check.setCookies,
        playerTag,
      });
    }

    const playerTag = await resolveOptionalGuestTag(guestId);
    return applyIdentityCookies(
      jsonNoStore({ accountsEnabled: true, signedIn: false }, 200),
      { setCookies: [], playerTag }
    );
  } catch (error) {
    return handleRouteError(error);
  }
}
