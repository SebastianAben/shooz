import { christmasSeasonAt, type ChristmasSeason } from "@/contracts/christmasSeason";
import {
  GACHA_ECONOMY,
  type GachaPullRequest,
  type GachaPullResponse,
  type ShardPurchaseRequest,
  type WalletDevAction,
  type WalletResponse,
  type WalletView,
} from "@/contracts/gacha";
import { DEVICE_ID_PATTERN } from "@/contracts/repositories";
import type { GachaBanner, PityState, SkinDefinition } from "@/contracts/skins";
import { getDb } from "@/db";
import { gachaBannersAt } from "@/repositories/local/gachaBanners";
import { SKIN_ROSTER } from "@/repositories/local/skinRoster";
import { executeGachaPulls, type RandomIntFn } from "./gachaPull";
import { createPgWalletStore } from "./pgWalletStore";
import { TriviaServiceError, isTriviaServiceError } from "./serviceError";
import {
  MAX_RECENT_REQUESTS,
  createDefaultWallet,
  createLocalWalletStore,
  hasChristmasPresent,
  rememberPaid,
  withChristmasPresent,
  type StoredWallet,
  type StoredWalletRequest,
  type WalletStore,
} from "./walletStore";

const WALLET_SERVICE_VERSION = 8;
const WALLET_STORE_VERSION = 3;
const DEV_ADD_COINS_AMOUNT = 1_000;
const DEV_ADD_SHARDS_AMOUNT = 500;

const EMPTY_PITY: PityState = {
  pullsSinceLastEpicOrHigher: 0,
  pullsSinceLastLegendaryOrHigher: 0,
  totalPulls: 0,
};

export interface PendingCoinMatch {
  readonly matchId: string;
  readonly coins: number;
  /** What the wallet remembers as paid. */
  readonly payKey: string;
}

export interface PendingCoinsSource {
  listPendingCoinMatches(clientId: string): Promise<readonly PendingCoinMatch[]>;
  clearMatchCoinsPending(matchId: string): Promise<void>;
}

export interface WalletService {
  getActiveBanners(): readonly GachaBanner[];
  getWallet(deviceId: string): Promise<WalletView>;
  getWalletResponse(deviceId: string): Promise<WalletResponse>;
  equipSkin(deviceId: string, skinId: string): Promise<WalletView>;
  equipSkinResponse(deviceId: string, skinId: string): Promise<WalletResponse>;
  pull(deviceId: string, request: GachaPullRequest): Promise<GachaPullResponse>;
  buyWithShards(
    deviceId: string,
    request: ShardPurchaseRequest
  ): Promise<WalletView>;
  buyWithShardsResponse(
    deviceId: string,
    request: ShardPurchaseRequest
  ): Promise<WalletResponse>;
  creditMatchCoins(
    deviceId: string,
    payKey: string,
    amount: number
  ): Promise<{ readonly credited: boolean; readonly wallet: WalletView }>;
  runDevAction(deviceId: string, action: WalletDevAction): Promise<WalletView>;
  runDevActionResponse(
    deviceId: string,
    action: WalletDevAction
  ): Promise<WalletResponse>;
  attachPendingCoinsSource(source: PendingCoinsSource): void;
}

export interface CreateWalletServiceOptions {
  readonly store?: WalletStore;
  readonly skins?: readonly SkinDefinition[];
  readonly banners?: readonly GachaBanner[];
  readonly randomInt?: RandomIntFn;
  /** The server's clock, in ms. Opens and closes the Christmas banner. */
  readonly now?: () => number;
}

function normalizeDeviceId(deviceId: string): string {
  if (typeof deviceId !== "string" || !DEVICE_ID_PATTERN.test(deviceId)) {
    throw new TriviaServiceError(
      400,
      "INVALID_CLIENT_ID",
      "A valid device UUID is required."
    );
  }
  return deviceId.toLowerCase();
}

function normalizeRequestId(requestId: string): string {
  if (typeof requestId !== "string" || !DEVICE_ID_PATTERN.test(requestId)) {
    throw new TriviaServiceError(
      400,
      "INVALID_REQUEST_ID",
      "requestId must be a valid UUID."
    );
  }
  return requestId.toLowerCase();
}

function toWalletView(wallet: StoredWallet, season: ChristmasSeason | null): WalletView {
  return {
    ownedSkinIds: [...wallet.ownedSkinIds],
    equippedSkinId: wallet.equippedSkinId,
    shoozCoins: wallet.shoozCoins,
    gachaTickets: wallet.gachaTickets,
    jerseyShards: wallet.jerseyShards,
    pityByBanner: Object.fromEntries(
      Object.entries(wallet.pityByBanner).map(([k, v]) => [k, { ...v }])
    ),
    ...(season && hasChristmasPresent(wallet.paidMatchIds, season) ? { christmasPresent: season.id } : {}),
  };
}

function appendRecentRequest(
  existing: readonly StoredWalletRequest[],
  entry: StoredWalletRequest
): readonly StoredWalletRequest[] {
  return [...existing, entry].slice(-MAX_RECENT_REQUESTS);
}

export function createWalletService(
  options: CreateWalletServiceOptions = {}
): WalletService {
  const store = options.store ?? createLocalWalletStore();
  const skins = options.skins ?? SKIN_ROSTER;
  const randomInt = options.randomInt;
  const now = options.now ?? Date.now;

  const skinById = new Map(skins.map((s) => [s.id, s]));
  const pendingSources = new Set<PendingCoinsSource>();

  function getActiveBanners(): readonly GachaBanner[] {
    const at = now();
    return (options.banners ?? gachaBannersAt(new Date(at))).filter((banner) =>
      banner.isActive &&
      at >= Date.parse(banner.startsAtIso) &&
      (banner.endsAtIso === null || at < Date.parse(banner.endsAtIso))
    );
  }

  const seasonNow = () => christmasSeasonAt(new Date(now()));
  /** Every change starts from the wallet with this season's present in it. */
  const opened = (existing: StoredWallet | null) =>
    withChristmasPresent(existing ?? createDefaultWallet(), seasonNow());
  /** Nothing new was asked, but the present may be: what an answer shows is saved. */
  const presentAdded = (existing: StoredWallet | null, wallet: StoredWallet) =>
    existing !== null && wallet !== existing;
  const view = (wallet: StoredWallet) => toWalletView(wallet, seasonNow());

  async function creditMatchCoins(
    rawDeviceId: string,
    payKey: string,
    amount: number
  ): Promise<{ readonly credited: boolean; readonly wallet: WalletView }> {
    const deviceId = normalizeDeviceId(rawDeviceId);
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      return { credited: false, wallet: view(opened(await store.getWallet(deviceId))) };
    }

    return await store.updateWallet<{
      readonly credited: boolean;
      readonly wallet: WalletView;
    }>(deviceId, (existing) => {
      const wallet = opened(existing);
      if (wallet.paidMatchIds.includes(payKey)) {
        return {
          wallet,
          value: { credited: false, wallet: view(wallet) },
          changed: presentAdded(existing, wallet),
        };
      }
      const nextWallet: StoredWallet = {
        ...wallet,
        shoozCoins: wallet.shoozCoins + amount,
        paidMatchIds: rememberPaid(wallet.paidMatchIds, payKey),
      };
      return {
        wallet: nextWallet,
        value: { credited: true, wallet: view(nextWallet) },
        changed: true,
      };
    }, { existingPlayerOnly: true });
  }

  async function flushPendingCoins(deviceId: string): Promise<void> {
    for (const source of pendingSources) {
      const pending = await source.listPendingCoinMatches(deviceId);
      for (const item of pending) {
        try {
          await creditMatchCoins(deviceId, item.payKey, item.coins);
          await source.clearMatchCoinsPending(item.matchId);
        } catch (error) {
          if (
            isTriviaServiceError(error) &&
            (error.code === "WALLET_BUSY" || error.code === "MATCH_BUSY")
          ) {
            // Keep pending for the next read or completion retry; still allow the read below.
            return;
          }
          throw error;
        }
      }
    }
  }

  async function getWallet(rawDeviceId: string): Promise<WalletView> {
    const deviceId = normalizeDeviceId(rawDeviceId);
    await flushPendingCoins(deviceId);
    const stored = await store.getWallet(deviceId);
    const season = seasonNow();
    // A visitor without a wallet sees the present. It is saved with the first thing that is.
    if (!stored || !season || hasChristmasPresent(stored.paidMatchIds, season)) return view(opened(stored));
    try {
      return await store.updateWallet<WalletView>(deviceId, (existing) => {
        const wallet = opened(existing);
        return { wallet, value: view(wallet), changed: presentAdded(existing, wallet) };
      });
    } catch (error) {
      if (isTriviaServiceError(error) && error.code === "WALLET_BUSY") return view(opened(stored));
      throw error;
    }
  }

  async function equipSkin(
    rawDeviceId: string,
    skinId: string
  ): Promise<WalletView> {
    const deviceId = normalizeDeviceId(rawDeviceId);
    if (typeof skinId !== "string" || skinId.length === 0) {
      throw new TriviaServiceError(
        400,
        "INVALID_SKIN_ID",
        "skinId must be a non-empty string."
      );
    }

    return await store.updateWallet<WalletView>(deviceId, (existing) => {
      const wallet = opened(existing);
      if (!wallet.ownedSkinIds.includes(skinId)) {
        throw new TriviaServiceError(
          403,
          "SKIN_NOT_OWNED",
          `Skin "${skinId}" is not owned by this wallet.`
        );
      }
      if (wallet.equippedSkinId === skinId) {
        return {
          wallet,
          value: view(wallet),
          changed: presentAdded(existing, wallet),
        };
      }
      const nextWallet: StoredWallet = {
        ...wallet,
        equippedSkinId: skinId,
      };
      return {
        wallet: nextWallet,
        value: view(nextWallet),
        changed: true,
      };
    });
  }

  async function pull(
    rawDeviceId: string,
    request: GachaPullRequest
  ): Promise<GachaPullResponse> {
    const deviceId = normalizeDeviceId(rawDeviceId);
    const requestId = normalizeRequestId(request.requestId);
    if (request.count !== 1 && request.count !== 10) {
      throw new TriviaServiceError(
        400,
        "INVALID_PULL_COUNT",
        "count must be 1 or 10."
      );
    }
    if (
      request.payWith !== "shooz_coins" &&
      request.payWith !== "gacha_tickets"
    ) {
      throw new TriviaServiceError(
        400,
        "INVALID_PAYMENT",
        'payWith must be "shooz_coins" or "gacha_tickets".'
      );
    }

    const fingerprint = JSON.stringify({
      kind: "pull",
      bannerId: request.bannerId,
      count: request.count,
      payWith: request.payWith,
    });

    return await store.updateWallet<GachaPullResponse>(deviceId, (existing) => {
      const wallet = opened(existing);

      const prior = wallet.recentRequests.find(
        (entry) => entry.requestId === requestId
      );
      if (prior) {
        if (prior.kind === "pull" && prior.fingerprint === fingerprint) {
          return {
            wallet,
            value: {
              items: prior.items,
              wallet: view(wallet),
            },
            changed: presentAdded(existing, wallet),
          };
        }
        throw new TriviaServiceError(
          409,
          "REQUEST_ID_REUSED",
          "requestId was already used for a different request."
        );
      }

      const banner = getActiveBanners().find((open) => open.id === request.bannerId);
      if (!banner) {
        throw new TriviaServiceError(
          404,
          "BANNER_NOT_FOUND",
          `Banner "${request.bannerId}" was not found.`
        );
      }

      // A pull from another tab may have found the last skin. Its coins are kept for the next ones (PB08 D8).
      if (banner.poolSkinIds.every((id) => wallet.ownedSkinIds.includes(id))) {
        throw new TriviaServiceError(
          409,
          "COLLECTION_COMPLETE",
          "Every skin of this banner is already owned."
        );
      }

      let nextCoins = wallet.shoozCoins;
      let nextTickets = wallet.gachaTickets;
      if (request.payWith === "shooz_coins") {
        const cost =
          request.count === 10
            ? Math.round(
                banner.costShoozCoins *
                  10 *
                  (1 - banner.tenPullDiscountPercent / 100)
              )
            : banner.costShoozCoins;
        if (wallet.shoozCoins < cost) {
          throw new TriviaServiceError(
            409,
            "NOT_ENOUGH_COINS",
            `Need ${cost} Shooz Coins to pull.`
          );
        }
        nextCoins -= cost;
      } else {
        const cost = banner.costGachaTickets * request.count;
        if (wallet.gachaTickets < cost) {
          throw new TriviaServiceError(
            409,
            "NOT_ENOUGH_TICKETS",
            `Need ${cost} Gacha Tickets to pull.`
          );
        }
        nextTickets -= cost;
      }

      const currentPity = wallet.pityByBanner[banner.id] ?? EMPTY_PITY;
      const pullResult = executeGachaPulls({
        banner,
        skins,
        count: request.count,
        ownedSkinIds: wallet.ownedSkinIds,
        pity: currentPity,
        randomInt,
      });

      const nextWallet: StoredWallet = {
        ...wallet,
        shoozCoins: nextCoins,
        gachaTickets: nextTickets,
        jerseyShards: wallet.jerseyShards + pullResult.shardsEarned,
        ownedSkinIds: [...wallet.ownedSkinIds, ...pullResult.newSkinIds],
        pityByBanner: {
          ...wallet.pityByBanner,
          [banner.id]: pullResult.updatedPity,
        },
        recentRequests: appendRecentRequest(wallet.recentRequests, {
          requestId,
          fingerprint,
          kind: "pull",
          items: pullResult.items,
        }),
      };

      return {
        wallet: nextWallet,
        value: {
          items: pullResult.items,
          wallet: view(nextWallet),
        },
        changed: true,
      };
    });
  }

  async function buyWithShards(
    rawDeviceId: string,
    request: ShardPurchaseRequest
  ): Promise<WalletView> {
    const deviceId = normalizeDeviceId(rawDeviceId);
    const requestId = normalizeRequestId(request.requestId);
    const fingerprint = JSON.stringify({
      kind: "shop",
      skinId: request.skinId,
    });

    return await store.updateWallet<WalletView>(deviceId, (existing) => {
      const wallet = opened(existing);

      const prior = wallet.recentRequests.find(
        (entry) => entry.requestId === requestId
      );
      if (prior) {
        if (prior.kind === "shop" && prior.fingerprint === fingerprint) {
          return {
            wallet,
            value: view(wallet),
            changed: presentAdded(existing, wallet),
          };
        }
        throw new TriviaServiceError(
          409,
          "REQUEST_ID_REUSED",
          "requestId was already used for a different request."
        );
      }

      const skin = skinById.get(request.skinId);
      if (!skin) {
        throw new TriviaServiceError(
          404,
          "SKIN_NOT_FOUND",
          `Skin "${request.skinId}" was not found.`
        );
      }

      if (wallet.ownedSkinIds.includes(skin.id)) {
        throw new TriviaServiceError(
          409,
          "ALREADY_OWNED",
          `Skin "${skin.id}" is already owned.`
        );
      }

      if (skin.isSeasonalChristmas && !seasonNow()) {
        throw new TriviaServiceError(
          409,
          "OUT_OF_SEASON",
          `Skin "${skin.id}" is only sold in the Christmas season.`
        );
      }

      const price = GACHA_ECONOMY.shopPrices[skin.rarity];
      if (wallet.jerseyShards < price) {
        throw new TriviaServiceError(
          409,
          "NOT_ENOUGH_SHARDS",
          `Need ${price} Jersey Shards to buy "${skin.id}".`
        );
      }

      const nextWallet: StoredWallet = {
        ...wallet,
        jerseyShards: wallet.jerseyShards - price,
        ownedSkinIds: [...wallet.ownedSkinIds, skin.id],
        recentRequests: appendRecentRequest(wallet.recentRequests, {
          requestId,
          fingerprint,
          kind: "shop",
        }),
      };

      return {
        wallet: nextWallet,
        value: view(nextWallet),
        changed: true,
      };
    });
  }

  async function runDevAction(
    rawDeviceId: string,
    action: WalletDevAction
  ): Promise<WalletView> {
    const deviceId = normalizeDeviceId(rawDeviceId);
    return await store.updateWallet<WalletView>(deviceId, (existing) => {
      const wallet = opened(existing);
      let nextWallet: StoredWallet;
      if (action === "add_coins") {
        nextWallet = {
          ...wallet,
          shoozCoins: wallet.shoozCoins + DEV_ADD_COINS_AMOUNT,
          jerseyShards: wallet.jerseyShards + DEV_ADD_SHARDS_AMOUNT,
        };
      } else if (action === "unlock_all") {
        const allIds = [
          ...new Set([...wallet.ownedSkinIds, ...skins.map((s) => s.id)]),
        ];
        nextWallet = {
          ...wallet,
          ownedSkinIds: allIds,
        };
      } else if (action === "reset") {
        nextWallet = opened(null);
      } else {
        throw new TriviaServiceError(
          400,
          "INVALID_DEV_ACTION",
          'action must be "unlock_all", "add_coins", or "reset".'
        );
      }

      return {
        wallet: nextWallet,
        value: view(nextWallet),
        changed: true,
      };
    });
  }

  function wrapResponse(wallet: WalletView): WalletResponse {
    return {
      wallet,
      banners: getActiveBanners(),
    };
  }

  return {
    getActiveBanners,
    getWallet,
    getWalletResponse: async (deviceId) => wrapResponse(await getWallet(deviceId)),
    equipSkin,
    equipSkinResponse: async (deviceId, skinId) =>
      wrapResponse(await equipSkin(deviceId, skinId)),
    pull,
    buyWithShards,
    buyWithShardsResponse: async (deviceId, request) =>
      wrapResponse(await buyWithShards(deviceId, request)),
    creditMatchCoins,
    runDevAction,
    runDevActionResponse: async (deviceId, action) =>
      wrapResponse(await runDevAction(deviceId, action)),
    attachPendingCoinsSource(source: PendingCoinsSource): void {
      pendingSources.add(source);
    },
  };
}

type VersionedWalletStore = WalletStore & {
  readonly __storeVersion?: number;
  readonly __dbUrl?: string;
};

interface GlobalWalletServiceContainer {
  __shoozServerWalletService?: WalletService & {
    readonly __serviceVersion: number;
    readonly __isDefaultSingleton?: boolean;
    readonly __dbUrl?: string;
  };
  __shoozServerWalletStore?: VersionedWalletStore;
}

const globalForWallet = globalThis as unknown as GlobalWalletServiceContainer;

function getSharedWalletStore(dbUrl: string): WalletStore {
  const existing = globalForWallet.__shoozServerWalletStore;
  if (
    existing?.__storeVersion === WALLET_STORE_VERSION &&
    existing.__dbUrl === dbUrl
  ) {
    return existing;
  }
  // Never fall back to files when DATABASE_URL is configured.
  const baseStore = dbUrl
    ? createPgWalletStore({ db: getDb(dbUrl)! })
    : createLocalWalletStore();
  const tagged: VersionedWalletStore = Object.assign(baseStore, {
    __storeVersion: WALLET_STORE_VERSION,
    __dbUrl: dbUrl,
  });
  globalForWallet.__shoozServerWalletStore = tagged;
  return tagged;
}

export function getServerWalletService(): WalletService {
  const dbUrl = process.env.DATABASE_URL?.trim() ?? "";
  const existing = globalForWallet.__shoozServerWalletService;
  if (
    existing?.__serviceVersion === WALLET_SERVICE_VERSION &&
    (existing.__isDefaultSingleton === false || existing.__dbUrl === dbUrl)
  ) {
    return existing;
  }
  const store = getSharedWalletStore(dbUrl);
  const service = Object.assign(createWalletService({ store }), {
    __serviceVersion: WALLET_SERVICE_VERSION,
    __isDefaultSingleton: true,
    __dbUrl: dbUrl,
  });
  globalForWallet.__shoozServerWalletService = service;
  return service;
}

export function isDefaultServerWalletService(service: WalletService): boolean {
  return (
    (service as { readonly __isDefaultSingleton?: boolean })
      .__isDefaultSingleton === true
  );
}

export function setServerWalletServiceForTesting(
  service: WalletService | undefined
): void {
  if (!service) {
    globalForWallet.__shoozServerWalletService = undefined;
    globalForWallet.__shoozServerWalletStore = undefined;
    return;
  }
  globalForWallet.__shoozServerWalletService = Object.assign(service, {
    __serviceVersion: WALLET_SERVICE_VERSION,
    __isDefaultSingleton: false,
  });
}
