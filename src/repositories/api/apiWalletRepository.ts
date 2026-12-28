import { PLAYER_TAG_HEADER } from "@/contracts/account";
import type {
  GachaPullResponse,
  WalletRepository,
  WalletResponse,
  WalletView,
} from "@/contracts/gacha";
import { getDeviceId, rotateDeviceId } from "@/repositories/local/deviceId";
import { createSafeLocalStorage, type KeyValueStore } from "@/repositories/local/storage";
import {
  ApiRequestError,
  apiRequest,
  withGuestMovedRetry,
  type ApiClientOptions,
} from "./apiClient";
import { getCurrentPlayerTag } from "./clientIdentity";

/** Last answer of the server, shown until the next one arrives. Never sent back. */
export const WALLET_CACHE_STORAGE_KEY = "football_krillion:wallet_view:v1";

export interface ApiWalletRepositoryOptions extends ApiClientOptions {
  readonly store?: KeyValueStore;
  readonly deviceId?: () => string | null;
  readonly rotateDeviceId?: () => string | null;
}

export type ApiWalletRepository = Required<WalletRepository>;

interface TaggedWalletCache {
  readonly playerTag: string | null;
  readonly wallet: WalletView;
}

function isWalletView(value: unknown): value is WalletView {
  const wallet = value as Partial<WalletView> | null;
  return Boolean(wallet) && Array.isArray(wallet!.ownedSkinIds) && typeof wallet!.equippedSkinId === "string" &&
    [wallet!.krillCoins, wallet!.gachaTickets, wallet!.jerseyShards].every((n) => Number.isSafeInteger(n));
}

function isTaggedWalletCache(value: unknown): value is TaggedWalletCache {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<TaggedWalletCache>;
  return (
    (candidate.playerTag === null || typeof candidate.playerTag === "string") &&
    isWalletView(candidate.wallet)
  );
}

export function createApiWalletRepository({
  store = createSafeLocalStorage(),
  deviceId = getDeviceId,
  rotateDeviceId: rotateId = deviceId === getDeviceId ? () => rotateDeviceId(store) : () => null,
  ...client
}: ApiWalletRepositoryOptions = {}): ApiWalletRepository {
  async function call<T>(
    path: string,
    body?: unknown,
    playerTag?: string | null
  ): Promise<{ readonly data: T; readonly playerTag: string | null }> {
    return await withGuestMovedRetry(
      async (id) => {
        if (!id) {
          throw new ApiRequestError(
            0,
            "NO_DEVICE_ID",
            "This browser cannot keep a wallet."
          );
        }
        let responseTag: string | null = null;
        const data = await apiRequest<T>(
          path,
          {
            method: body === undefined ? "GET" : "POST",
            headers: {
              "x-fk-client-id": id,
              ...(playerTag ? { [PLAYER_TAG_HEADER]: playerTag } : {}),
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          },
          client,
          (response) => {
            responseTag = response.headers.get(PLAYER_TAG_HEADER)?.trim() || null;
          }
        );
        return { data, playerTag: responseTag ?? getCurrentPlayerTag() };
      },
      deviceId,
      // Only reading starts over as a new guest. A pull or purchase of the old one must not be paid by the new one.
      body === undefined ? rotateId : () => null
    );
  }

  function keep(wallet: WalletView, playerTag: string | null): WalletView {
    const entry: TaggedWalletCache = { playerTag, wallet };
    store.setItem(WALLET_CACHE_STORAGE_KEY, JSON.stringify(entry));
    return wallet;
  }

  return {
    getCachedWallet() {
      const expectedTag = getCurrentPlayerTag();
      try {
        const cached: unknown = JSON.parse(
          store.getItem(WALLET_CACHE_STORAGE_KEY) ?? "null"
        );
        if (isTaggedWalletCache(cached)) {
          if (expectedTag !== null && cached.playerTag !== expectedTag) {
            store.removeItem(WALLET_CACHE_STORAGE_KEY);
            return null;
          }
          return cached.wallet;
        }
        if (isWalletView(cached)) {
          if (expectedTag !== null) {
            store.removeItem(WALLET_CACHE_STORAGE_KEY);
            return null;
          }
          return cached;
        }
        return null;
      } catch {
        return null;
      }
    },
    async getWallet() {
      const { data, playerTag } = await call<WalletResponse>("/api/wallet");
      return keep(data.wallet, playerTag);
    },
    async equipSkin(skinId) {
      const { data, playerTag } = await call<WalletResponse>("/api/wallet/equip", { skinId });
      return keep(data.wallet, playerTag);
    },
    async pull(request, tag) {
      const { data, playerTag } = await call<GachaPullResponse>("/api/gacha/pull", request, tag);
      keep(data.wallet, playerTag);
      return data;
    },
    async buyWithShards(request) {
      const { data, playerTag } = await call<WalletResponse>("/api/gacha/shop", request);
      return keep(data.wallet, playerTag);
    },
    async runDevAction(action) {
      const { data, playerTag } = await call<WalletResponse>("/api/wallet/dev", { action });
      return keep(data.wallet, playerTag);
    },
  };
}
