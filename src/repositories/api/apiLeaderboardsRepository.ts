import type { LeaderboardPage, LeaderboardsRepository } from "@/contracts/leaderboards";
import { apiRequest, withGuestMovedRetry, type ApiClientOptions } from "./apiClient";

export function createApiLeaderboardsRepository(
  options: ApiClientOptions = {}
): LeaderboardsRepository {
  return {
    getPage(board, offset = 0): Promise<LeaderboardPage> {
      return withGuestMovedRetry((clientId) =>
        apiRequest<LeaderboardPage>(
          `/api/leaderboards/${board}?offset=${offset}`,
          { method: "GET", headers: clientId ? { "x-shooz-client-id": clientId } : undefined },
          options
        )
      );
    },
  };
}
