import type { NextRequest } from "next/server";
import { getServerTriviaService, handleRouteError, jsonNoStore } from "@/server/trivia";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  try {
    const clientId = request.nextUrl.searchParams.get("clientId") ?? undefined;
    return jsonNoStore(await getServerTriviaService().getDailyStatus(clientId));
  } catch (error) {
    return handleRouteError(error);
  }
}
