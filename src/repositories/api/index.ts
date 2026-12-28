import type { RankedRepository } from "@/contracts/ranked";
import {
  createApiMatchSessionBridge,
  type ApiClientOptions,
  type ApiMatchSessionBridge,
} from "./apiClient";
import {
  createApiMatchRepository,
  type ApiMatchRepository,
} from "./apiMatchRepository";
import { createApiRankedRepository } from "./apiRankedRepository";
import { createApiTriviaRepository, type ApiTriviaRepository } from "./apiTriviaRepository";

export * from "./apiClient";
export * from "./clientIdentity";
export * from "./entityCatalogClient";
export * from "./apiTriviaRepository";
export * from "./apiMatchRepository";
export * from "./apiWalletRepository";
export * from "./apiAccountRepository";
export * from "./apiRankedRepository";
export * from "./apiLeaderboardsRepository";

export interface ApiRepositoriesBundle {
  readonly triviaRepo: ApiTriviaRepository;
  readonly matchRepo: ApiMatchRepository;
  readonly rankedRepo: RankedRepository;
  readonly bridge: ApiMatchSessionBridge;
}

/**
 * Convenience factory pairing `createApiTriviaRepository` and `createApiMatchRepository`
 * over a shared session bridge for clean Part B shell wiring.
 */
export function createApiRepositories(
  options: ApiClientOptions = {}
): ApiRepositoriesBundle {
  const bridge = createApiMatchSessionBridge();
  return {
    triviaRepo: createApiTriviaRepository({ ...options, bridge }),
    matchRepo: createApiMatchRepository({ ...options, bridge }),
    rankedRepo: createApiRankedRepository(options),
    bridge,
  };
}
