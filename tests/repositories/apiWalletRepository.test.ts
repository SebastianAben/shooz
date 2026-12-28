import { describe, expect, it, vi } from "vitest";
import { DEVICE_ID_COOKIE } from "@/contracts/gacha";
import {
  WALLET_CACHE_STORAGE_KEY,
  createApiWalletRepository,
} from "@/repositories/api";
import { DEVICE_ID_STORAGE_KEY, getDeviceId } from "@/repositories/local/deviceId";
import { LOCAL_PREFERENCES_STORAGE_KEY } from "@/repositories/local/userPreferencesRepository";

const OLD_INVENTORY_KEY = "football_krillion:skin_inventory:v1";

const wallet = {
  ownedSkinIds: ["skin-penguin"], equippedSkinId: "skin-penguin",
  krillCoins: 300, gachaTickets: 1, jerseyShards: 0, pityByBanner: {},
};
const DEVICE = "123e4567-e89b-42d3-a456-426614174000";

function setup(saved: Readonly<Record<string, string>> = {}, answer = () => Response.json({ wallet, banners: [] })) {
  const values = new Map(Object.entries(saved));
  const store = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
  const fetchImpl = vi.fn<typeof fetch>(async () => answer());
  const repo = createApiWalletRepository({ store, fetchImpl, deviceId: () => DEVICE });
  const calls = () => fetchImpl.mock.calls.map(([url, init]) => [String(url), init?.body ? JSON.parse(String(init.body)) : null]);
  return { repo, values, fetchImpl, calls };
}

describe("wallet in the browser", () => {
  it("loads the wallet directly without calling /api/wallet/import even when old coins remain in localStorage (PB10 D5)", async () => {
    const withOldCoins = setup({
      [OLD_INVENTORY_KEY]: JSON.stringify({ krillCoins: 870 }),
      [LOCAL_PREFERENCES_STORAGE_KEY]: "{}",
    });
    await expect(withOldCoins.repo.getWallet()).resolves.toEqual(wallet);
    expect(withOldCoins.calls()).toEqual([["/api/wallet", null]]);

    const fresh = setup();
    await expect(fresh.repo.getWallet()).resolves.toEqual(wallet);
    expect(fresh.calls()).toEqual([["/api/wallet", null]]);
  });

  it("remembers the last answer, and ignores a damaged copy", async () => {
    const { repo, values } = setup();
    expect(repo.getCachedWallet()).toBeNull();
    await repo.getWallet();
    expect(repo.getCachedWallet()).toEqual(wallet);
    for (const bad of ["{", "null", '{"krillCoins":5}']) {
      values.set(WALLET_CACHE_STORAGE_KEY, bad);
      expect(repo.getCachedWallet()).toBeNull();
    }
  });

  it("takes the device id back from the cookie when the browser cleared its storage", () => {
    localStorage.clear();
    document.cookie = `${DEVICE_ID_COOKIE}=${DEVICE}; path=/`;
    expect(getDeviceId()).toBe(DEVICE);
    expect(localStorage.getItem(DEVICE_ID_STORAGE_KEY)).toBe(DEVICE);
    document.cookie = `${DEVICE_ID_COOKIE}=; path=/; max-age=0`;
    localStorage.clear();
  });
});
