import type { RankedRepository, RankedStatus } from "@/contracts/ranked";
import { getDeviceId, rotateDeviceId } from "@/repositories/local/deviceId";
import {
  apiRequest,
  withGuestMovedRetry,
  type ApiClientOptions,
} from "./apiClient";

export interface ApiRankedRepositoryOptions extends ApiClientOptions {
  readonly deviceId?: () => string | null;
  readonly rotateDeviceId?: () => string | null;
}

export function createApiRankedRepository({
  deviceId = getDeviceId,
  rotateDeviceId: rotateId = deviceId === getDeviceId ? rotateDeviceId : () => null,
  ...client
}: ApiRankedRepositoryOptions = {}): RankedRepository {
  return {
    async getStatus(): Promise<RankedStatus> {
      return await withGuestMovedRetry(
        async (id) =>
          await apiRequest<RankedStatus>(
            "/api/ranked",
            {
              method: "GET",
              headers: id ? { "x-shooz-client-id": id } : undefined,
            },
            client
          ),
        deviceId,
        rotateId
      );
    },

    async markNewsSeen(weekId: string): Promise<void> {
      await apiRequest("/api/ranked/seen", { method: "POST", body: JSON.stringify({ weekId }) }, client);
    },
  };
}
