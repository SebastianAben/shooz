import type {
  GachaPullResponse,
  WalletRepository,
  WalletResponse,
  WalletView,
} from "@/contracts/gacha";
import { getDeviceId } from "@/repositories/local/deviceId";
import { createSafeLocalStorage, type KeyValueStore } from "@/repositories/local/storage";
import { ApiRequestError, apiRequest, type ApiClientOptions } from "./apiClient";

/** Last answer of the server, shown until the next one arrives. Never sent back. */
export const WALLET_CACHE_STORAGE_KEY = "football_krillion:wallet_view:v1";

export interface ApiWalletRepositoryOptions extends ApiClientOptions {
  readonly store?: KeyValueStore;
  readonly deviceId?: () => string | null;
}

export type ApiWalletRepository = Required<WalletRepository>;

function isWalletView(value: unknown): value is WalletView {
  const wallet = value as Partial<WalletView> | null;
  return Boolean(wallet) && Array.isArray(wallet!.ownedSkinIds) && typeof wallet!.equippedSkinId === "string" &&
    [wallet!.krillCoins, wallet!.gachaTickets, wallet!.jerseyShards].every((n) => Number.isSafeInteger(n));
}

export function createApiWalletRepository({
  store = createSafeLocalStorage(),
  deviceId = getDeviceId,
  ...client
}: ApiWalletRepositoryOptions = {}): ApiWalletRepository {
  async function call<T>(path: string, body?: unknown): Promise<T> {
    const id = deviceId();
    if (!id) throw new ApiRequestError(0, "NO_DEVICE_ID", "This browser cannot keep a wallet.");
    return apiRequest<T>(path, {
      method: body === undefined ? "GET" : "POST",
      headers: { "x-fk-client-id": id },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }, client);
  }

  function keep(wallet: WalletView): WalletView {
    store.setItem(WALLET_CACHE_STORAGE_KEY, JSON.stringify(wallet));
    return wallet;
  }

  return {
    getCachedWallet() {
      try {
        const cached: unknown = JSON.parse(store.getItem(WALLET_CACHE_STORAGE_KEY) ?? "null");
        return isWalletView(cached) ? cached : null;
      } catch {
        return null;
      }
    },
    async getWallet() {
      return keep((await call<WalletResponse>("/api/wallet")).wallet);
    },
    async equipSkin(skinId) {
      return keep((await call<WalletResponse>("/api/wallet/equip", { skinId })).wallet);
    },
    async pull(request) {
      const response = await call<GachaPullResponse>("/api/gacha/pull", request);
      keep(response.wallet);
      return response;
    },
    async buyWithShards(request) {
      return keep((await call<WalletResponse>("/api/gacha/shop", request)).wallet);
    },
    async runDevAction(action) {
      return keep((await call<WalletResponse>("/api/wallet/dev", { action })).wallet);
    },
  };
}
