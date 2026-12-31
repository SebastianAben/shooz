import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { quietSeason } from "../../helpers/quietSeason";
import { DEVICE_ID_COOKIE, GACHA_ECONOMY } from "@/contracts/gacha";
import { ALL_STAR_MIX } from "@/repositories/local/gachaBanners";
import { SKIN_ROSTER } from "@/repositories/local/skinRoster";
import { GET as getWalletRoute } from "@/app/api/wallet/route";
import { POST as equipWalletRoute } from "@/app/api/wallet/equip/route";
import { POST as devWalletRoute } from "@/app/api/wallet/dev/route";
import { POST as gachaPullRoute } from "@/app/api/gacha/pull/route";
import { POST as gachaShopRoute } from "@/app/api/gacha/shop/route";
import {
  createLocalWalletStore,
  createWalletService,
  getServerWalletService,
  setServerWalletServiceForTesting,
} from "@/server/wallet";

const DEVICE_A = "14f8422c-53e9-4734-9b39-033bd511f232";
const REQ_1 = "11111111-1111-4111-8111-111111111111";
const REQ_2 = "22222222-2222-4222-8222-222222222222";

describe("Wallet & Gacha API routes", () => {
  beforeEach(() => {
    setServerWalletServiceForTesting(
      createWalletService({ now: quietSeason,
        store: createLocalWalletStore({ persistFilePath: null }),
        randomInt: () => 0,
      })
    );
  });

  afterEach(() => {
    setServerWalletServiceForTesting(undefined);
    vi.unstubAllEnvs();
  });

  it("rejects missing or malformed x-shooz-client-id with 400 INVALID_CLIENT_ID across all routes", async () => {
    const routes = [
      () => getWalletRoute(new NextRequest("http://localhost:3000/api/wallet")),
      () => getWalletRoute(new NextRequest("http://localhost:3000/api/wallet", { headers: { "x-shooz-client-id": "bad-id" } })),
      () => equipWalletRoute(new NextRequest("http://localhost:3000/api/wallet/equip", { method: "POST", body: JSON.stringify({ skinId: "skin-penguin" }) })),
      () => gachaPullRoute(new NextRequest("http://localhost:3000/api/gacha/pull", { method: "POST", body: JSON.stringify({ bannerId: ALL_STAR_MIX.id, count: 1, payWith: "shooz_coins", requestId: REQ_1 }) })),
      () => gachaShopRoute(new NextRequest("http://localhost:3000/api/gacha/shop", { method: "POST", body: JSON.stringify({ skinId: "skin-gorilla", requestId: REQ_1 }) })),
      () => devWalletRoute(new NextRequest("http://localhost:3000/api/wallet/dev", { method: "POST", body: JSON.stringify({ action: "add_coins" }) })),
    ];

    for (const call of routes) {
      const res = await call();
      expect(res.status).toBe(400);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(await res.json()).toMatchObject({ error: { code: "INVALID_CLIENT_ID" } });
    }
  });

  it("GET /api/wallet returns WalletResponse and sets DEVICE_ID_COOKIE (Secure only on HTTPS, never HttpOnly)", async () => {
    // HTTP request -> no Secure flag
    const httpRes = await getWalletRoute(
      new NextRequest("http://localhost:3000/api/wallet", {
        headers: { "x-shooz-client-id": DEVICE_A.toUpperCase() },
      })
    );
    expect(httpRes.status).toBe(200);
    expect(httpRes.headers.get("Cache-Control")).toBe("no-store");
    const httpBody = await httpRes.json();
    expect(httpBody.wallet.equippedSkinId).toBe(GACHA_ECONOMY.starterSkinId);
    expect(httpBody.banners).toHaveLength(1);
    expect(httpBody.banners[0].id).toBe(ALL_STAR_MIX.id);

    const httpCookie = httpRes.headers.get("set-cookie") ?? "";
    expect(httpCookie).toContain(`${DEVICE_ID_COOKIE}=${DEVICE_A}`);
    expect(httpCookie).toContain("Max-Age=34560000");
    expect(httpCookie).toContain("Path=/");
    expect(httpCookie.toLowerCase()).toContain("samesite=lax");
    expect(httpCookie.toLowerCase()).not.toContain("httponly");
    expect(httpCookie.toLowerCase()).not.toContain("secure");

    // Direct HTTPS request -> includes Secure flag
    const httpsRes = await getWalletRoute(
      new NextRequest("https://shooz.example.com/api/wallet", {
        headers: { "x-shooz-client-id": DEVICE_A },
      })
    );
    const httpsCookie = httpsRes.headers.get("set-cookie") ?? "";
    expect(httpsCookie.toLowerCase()).toContain("secure");
    expect(httpsCookie.toLowerCase()).not.toContain("httponly");

    // Reverse-proxied HTTPS via x-forwarded-proto -> includes Secure flag
    const proxiedRes = await getWalletRoute(
      new NextRequest("http://127.0.0.1:3000/api/wallet", {
        headers: {
          "x-shooz-client-id": DEVICE_A,
          "x-forwarded-proto": "https",
        },
      })
    );
    expect((proxiedRes.headers.get("set-cookie") ?? "").toLowerCase()).toContain("secure");
  });

  it("handles equip, pull, and shop routes with strict validation", async () => {
    const headers = {
      "Content-Type": "application/json",
      "x-shooz-client-id": DEVICE_A,
    };

    // Equip validation & 403 for unowned
    const unownedEquip = await equipWalletRoute(
      new NextRequest("http://localhost:3000/api/wallet/equip", {
        method: "POST",
        headers,
        body: JSON.stringify({ skinId: "skin-gorilla" }),
      })
    );
    expect(unownedEquip.status).toBe(403);
    expect(await unownedEquip.json()).toMatchObject({ error: { code: "SKIN_NOT_OWNED" } });

    const validEquip = await equipWalletRoute(
      new NextRequest("http://localhost:3000/api/wallet/equip", {
        method: "POST",
        headers,
        body: JSON.stringify({ skinId: GACHA_ECONOMY.starterSkinId }),
      })
    );
    expect(validEquip.status).toBe(200);
    expect((await validEquip.json()).wallet.equippedSkinId).toBe(GACHA_ECONOMY.starterSkinId);

    // Pull validation: bad count, bad payWith, bad requestId, unknown banner 404
    for (const payload of [
      { bannerId: ALL_STAR_MIX.id, count: 5, payWith: "shooz_coins", requestId: REQ_1 },
      { bannerId: ALL_STAR_MIX.id, count: 1, payWith: "jersey_shards", requestId: REQ_1 },
      { bannerId: ALL_STAR_MIX.id, count: 1, payWith: "shooz_coins", requestId: "not-a-uuid" },
      { bannerId: "", count: 1, payWith: "shooz_coins", requestId: REQ_1 },
    ]) {
      const bad = await gachaPullRoute(
        new NextRequest("http://localhost:3000/api/gacha/pull", {
          method: "POST",
          headers,
          body: JSON.stringify(payload),
        })
      );
      expect(bad.status).toBe(400);
    }

    const unknownBanner = await gachaPullRoute(
      new NextRequest("http://localhost:3000/api/gacha/pull", {
        method: "POST",
        headers,
        body: JSON.stringify({
          bannerId: "nonexistent-banner",
          count: 1,
          payWith: "shooz_coins",
          requestId: REQ_1,
        }),
      })
    );
    expect(unknownBanner.status).toBe(404);

    // Valid pull -> 200 GachaPullResponse
    const pullRes = await gachaPullRoute(
      new NextRequest("http://localhost:3000/api/gacha/pull", {
        method: "POST",
        headers,
        body: JSON.stringify({
          bannerId: ALL_STAR_MIX.id,
          count: 1,
          payWith: "shooz_coins",
          requestId: REQ_1,
        }),
      })
    );
    expect(pullRes.status).toBe(200);
    const pullBody = await pullRes.json();
    expect(pullBody.items).toHaveLength(1);
    expect(pullBody.wallet.shoozCoins).toBe(200);

    // Add shards via dev route, then buy from shop
    const addRes = await devWalletRoute(
      new NextRequest("http://localhost:3000/api/wallet/dev", {
        method: "POST",
        headers,
        body: JSON.stringify({ action: "add_coins" }),
      })
    );
    expect(addRes.status).toBe(200);
    expect((await addRes.json()).wallet).toMatchObject({ shoozCoins: 1200, jerseyShards: 510 });

    const shopBadUuid = await gachaShopRoute(
      new NextRequest("http://localhost:3000/api/gacha/shop", {
        method: "POST",
        headers,
        body: JSON.stringify({ skinId: "skin-gorilla", requestId: "bad" }),
      })
    );
    expect(shopBadUuid.status).toBe(400);

    const shopRes = await gachaShopRoute(
      new NextRequest("http://localhost:3000/api/gacha/shop", {
        method: "POST",
        headers,
        body: JSON.stringify({ skinId: "skin-gorilla", requestId: REQ_2 }),
      })
    );
    expect(shopRes.status).toBe(200);
    const shopBody = await shopRes.json();
    expect(shopBody.wallet.ownedSkinIds).toContain("skin-gorilla");
    expect(shopBody.wallet.jerseyShards).toBe(430);
    expect(shopBody.banners).toHaveLength(1);
  });

  it("gates POST /api/wallet/dev in production unless SHOOZ_DEV_TOOLS=1 and supports unlock_all + reset", async () => {
    const headers = {
      "Content-Type": "application/json",
      "x-shooz-client-id": DEVICE_A,
    };

    // Non-production: unlock_all and reset work
    const unlockRes = await devWalletRoute(
      new NextRequest("http://localhost:3000/api/wallet/dev", {
        method: "POST",
        headers,
        body: JSON.stringify({ action: "unlock_all" }),
      })
    );
    expect(unlockRes.status).toBe(200);
    expect((await unlockRes.json()).wallet.ownedSkinIds).toHaveLength(SKIN_ROSTER.length);

    const resetRes = await devWalletRoute(
      new NextRequest("http://localhost:3000/api/wallet/dev", {
        method: "POST",
        headers,
        body: JSON.stringify({ action: "reset" }),
      })
    );
    expect(resetRes.status).toBe(200);
    expect((await resetRes.json()).wallet).toMatchObject({
      shoozCoins: GACHA_ECONOMY.startingShoozCoins,
      gachaTickets: GACHA_ECONOMY.startingGachaTickets,
      jerseyShards: 0,
      ownedSkinIds: [GACHA_ECONOMY.starterSkinId],
      equippedSkinId: GACHA_ECONOMY.starterSkinId,
    });

    // Production without SHOOZ_DEV_TOOLS -> 404
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SHOOZ_DEV_TOOLS", "");
    const prodBlocked = await devWalletRoute(
      new NextRequest("http://localhost:3000/api/wallet/dev", {
        method: "POST",
        headers,
        body: JSON.stringify({ action: "add_coins" }),
      })
    );
    expect(prodBlocked.status).toBe(404);

    // Production with SHOOZ_DEV_TOOLS=1 -> 200
    vi.stubEnv("SHOOZ_DEV_TOOLS", "1");
    const prodAllowed = await devWalletRoute(
      new NextRequest("http://localhost:3000/api/wallet/dev", {
        method: "POST",
        headers,
        body: JSON.stringify({ action: "add_coins" }),
      })
    );
    expect(prodAllowed.status).toBe(200);
    expect((await prodAllowed.json()).wallet.shoozCoins).toBe(1300);
  });

  it("replaces outdated HMR wallet service singletons", () => {
    const current = getServerWalletService();
    const globals = globalThis as typeof globalThis & { __shoozServerWalletService?: object };
    const stale = { ...current, __serviceVersion: 0 };
    globals.__shoozServerWalletService = stale;
    const refreshed = getServerWalletService();
    expect(refreshed).not.toBe(stale);
  });
});
