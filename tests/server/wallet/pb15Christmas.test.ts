/** PB15: the limited banner, the festive shelf of the shop and the present, on the server's clock. */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CHRISTMAS_PRESENT_TICKETS, christmasSeasonAt } from "@/contracts/christmasSeason";
import { GACHA_ECONOMY } from "@/contracts/gacha";
import { SKIN_RARITIES } from "@/contracts/skins";
import { ALL_STAR_MIX, gachaBannersAt } from "@/repositories/local/gachaBanners";
import { SKIN_ROSTER } from "@/repositories/local/skinRoster";
import { MAX_PAID_MATCH_IDS, createDefaultWallet, createLocalWalletStore, createWalletService } from "@/server/wallet";

const IN_SEASON = Date.parse("2026-12-30T12:00:00Z");
const LAST_MS = Date.parse("2027-01-15T23:59:59.999Z");
const CLOSED = LAST_MS + 1;
const festive = SKIN_ROSTER.filter((s) => s.isSeasonalChristmas);
const byId = new Map(SKIN_ROSTER.map((s) => [s.id, s]));

function setup(at = IN_SEASON) {
  const clock = { at };
  const store = createLocalWalletStore({ persistFilePath: null });
  const service = createWalletService({ store, now: () => clock.at });
  const player = randomUUID();
  const give = (patch: object) =>
    store.updateWallet(player, (w) => ({ wallet: { ...(w ?? createDefaultWallet()), ...patch }, value: null }));
  const pull = (requestId: string = randomUUID(), count: 1 | 10 = 1) =>
    service.pull(player, { bannerId: "christmas-limited", count, payWith: "shooz_coins", requestId });
  return { clock, store, service, player, give, pull };
}

describe("season", () => {
  it.each([
    ["2026-11-30T23:59:59.999Z", null], ["2026-12-01T00:00:00Z", "2026"], ["2027-01-15T23:59:59.999Z", "2026"],
    ["2027-01-16T00:00:00Z", null], ["2027-12-01T00:00:00Z", "2027"],
  ])("%s: %s", (iso, id) => expect(christmasSeasonAt(new Date(iso))?.id ?? null).toBe(id));
});

describe("banner", () => {
  it("has a skin of every rarity, and everything rarer than Common is festive", () => {
    const banner = gachaBannersAt(new Date(IN_SEASON))[1]!;
    const pool = banner.poolSkinIds.map((id) => byId.get(id)!);
    expect(new Set(pool.map((s) => s.rarity))).toEqual(new Set(SKIN_RARITIES));
    expect(pool.filter((s) => s.rarity !== "C")).toEqual(festive);
    expect(pool.filter((s) => s.rarity === "C").some((s) => s.isSeasonalChristmas)).toBe(false);
    expect([banner.costShoozCoins, banner.costGachaTickets]).toEqual([ALL_STAR_MIX.costShoozCoins, ALL_STAR_MIX.costGachaTickets]);
  });

  it("never puts a festive skin in All-Star Mix", () => {
    expect(ALL_STAR_MIX.poolSkinIds).toHaveLength(14);
    expect(festive.filter((s) => ALL_STAR_MIX.poolSkinIds.includes(s.id))).toEqual([]);
  });

  it("closes on the server's clock and spends nothing afterwards, but still answers an old request", async () => {
    const t = setup(LAST_MS);
    await t.give({ shoozCoins: 1000 });
    const id = randomUUID();
    const first = await t.pull(id);
    t.clock.at = CLOSED;
    await expect(t.pull()).rejects.toMatchObject({ statusCode: 404, code: "BANNER_NOT_FOUND" });
    expect((await t.pull(id)).items).toEqual(first.items);
    expect((await t.service.getWallet(t.player)).shoozCoins).toBe(900);
    expect(t.service.getActiveBanners().map((b) => b.id)).toEqual(["all-star-mix"]);
  });

  it("keeps its promises apart from All-Star Mix, and until the next season", async () => {
    const t = setup();
    await t.give({ shoozCoins: 5000 });
    await t.pull(randomUUID(), 10);
    const pity = (await t.service.getWallet(t.player)).pityByBanner;
    expect(pity["christmas-limited"]?.totalPulls).toBe(10);
    expect(pity["all-star-mix"]).toBeUndefined();
    t.clock.at = Date.parse("2027-12-01T00:00:00Z");
    await t.pull();
    expect((await t.service.getWallet(t.player)).pityByBanner["christmas-limited"]?.totalPulls).toBe(11);
  });
});

describe("Shard Shop", () => {
  it("sells festive skins only in their season, and they stay wearable", async () => {
    const t = setup();
    const [skin, other] = festive;
    await t.give({ jerseyShards: 9000 });
    const buy = (skinId: string) => t.service.buyWithShards(t.player, { skinId, requestId: randomUUID() });
    expect((await buy(skin!.id)).jerseyShards).toBe(9000 - GACHA_ECONOMY.shopPrices[skin!.rarity]);
    t.clock.at = CLOSED;
    await expect(buy(other!.id)).rejects.toMatchObject({ statusCode: 409, code: "OUT_OF_SEASON" });
    expect((await t.service.equipSkin(t.player, skin!.id)).equippedSkinId).toBe(skin!.id);
  });
});

describe("present", () => {
  const start = GACHA_ECONOMY.startingGachaTickets;

  it("is given once per season, also to many requests at once", async () => {
    const t = setup();
    await t.give({ shoozCoins: 5 });
    const views = await Promise.all(Array.from({ length: 20 }, () => t.service.getWallet(t.player)));
    expect(new Set(views.map((w) => w.gachaTickets))).toEqual(new Set([start + CHRISTMAS_PRESENT_TICKETS]));
    expect((await t.store.getWallet(t.player))!.gachaTickets).toBe(start + CHRISTMAS_PRESENT_TICKETS);
    t.clock.at = CLOSED;
    const later = await t.service.getWallet(t.player);
    expect([later.gachaTickets, later.christmasPresent]).toEqual([start + CHRISTMAS_PRESENT_TICKETS, undefined]);
    t.clock.at = Date.parse("2027-12-01T00:00:00Z");
    expect((await t.service.getWallet(t.player)).gachaTickets).toBe(start + 2 * CHRISTMAS_PRESENT_TICKETS);
  });

  it("is seen by a visitor, saves no wallet for one who only looks, and can be spent at once", async () => {
    const t = setup();
    expect(await t.service.getWallet(t.player)).toMatchObject({ gachaTickets: start + CHRISTMAS_PRESENT_TICKETS, christmasPresent: "2026" });
    expect(await t.store.getWallet(t.player)).toBeNull();
    for (let i = start + CHRISTMAS_PRESENT_TICKETS; i > 0; i -= 1) {
      const { wallet } = await t.service.pull(t.player, { bannerId: "christmas-limited", count: 1, payWith: "gacha_tickets", requestId: randomUUID() });
      expect(wallet.gachaTickets).toBe(i - 1);
    }
    expect((await t.service.getWallet(t.player)).gachaTickets).toBe(0);
  });

  it("is saved whenever an answer shows it, also when a pull or an equip is only repeated", async () => {
    const t = setup(Date.parse("2027-11-30T12:00:00Z"));
    await t.give({ shoozCoins: 1000, gachaTickets: 0 });
    const old = { bannerId: "all-star-mix", count: 1, payWith: "shooz_coins", requestId: randomUUID() } as const;
    await t.service.pull(t.player, old);
    t.clock.at = Date.parse("2027-12-01T12:00:00Z");
    expect((await t.service.pull(t.player, old)).wallet.gachaTickets).toBe(CHRISTMAS_PRESENT_TICKETS);
    t.clock.at = Date.parse("2028-01-16T00:00:00Z");
    expect((await t.service.getWallet(t.player)).gachaTickets).toBe(CHRISTMAS_PRESENT_TICKETS);

    const u = setup();
    await u.give({ gachaTickets: 0 });
    await u.service.equipSkin(u.player, createDefaultWallet().equippedSkinId);
    u.clock.at = CLOSED;
    expect((await u.service.getWallet(u.player)).gachaTickets).toBe(CHRISTMAS_PRESENT_TICKETS);
  });

  it("is not given outside the season", async () => {
    const t = setup(CLOSED);
    await t.give({});
    expect((await t.service.getWallet(t.player)).gachaTickets).toBe(start);
  });

  it("is not given again after a thousand matches", async () => {
    const t = setup();
    await t.service.creditMatchCoins(t.player, "first", 1);
    await t.give({ paidMatchIds: [...(await t.store.getWallet(t.player))!.paidMatchIds, ...Array.from({ length: MAX_PAID_MATCH_IDS - 2 }, (_, i) => `m${i}`)] });
    for (const key of ["a", "b", "c"]) await t.service.creditMatchCoins(t.player, key, 1);
    const stored = (await t.store.getWallet(t.player))!;
    expect(stored.paidMatchIds).toHaveLength(MAX_PAID_MATCH_IDS);
    expect(stored.paidMatchIds).not.toContain("first");
    expect((await t.service.getWallet(t.player)).gachaTickets).toBe(start + CHRISTMAS_PRESENT_TICKETS);
  });
});
