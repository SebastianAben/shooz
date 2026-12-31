// @vitest-environment node
/** Regressions from the Phase 2 bug hunt (26 Dec 2026): coins and pulls that got lost or paid twice. */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GET as getWalletRoute } from "@/app/api/wallet/route";
import type { GameMode } from "@/contracts/game";
import { SKIN_ROSTER } from "@/repositories/local/skinRoster";
import {
  createLocalServerStore, createServerTriviaService, getServerTriviaService, loadCuratedDataset, setServerTriviaServiceForTesting,
} from "@/server/trivia";
import { createLocalWalletStore, createWalletService, setServerWalletServiceForTesting } from "@/server/wallet";
import { quietSeason } from "../helpers/quietSeason";

const dataset = loadCuratedDataset();
const clientId = randomUUID();
const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  setServerTriviaServiceForTesting(undefined);
  setServerWalletServiceForTesting(undefined);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const pullOnce = () => ({ bannerId: "all-star-mix", count: 1 as const, payWith: "shooz_coins" as const, requestId: randomUUID() });

/** A server on files, that can be started again. */
function server() {
  const dir = mkdtempSync(join(tmpdir(), "fk-phase2-"));
  dirs.push(dir);
  const matchFile = join(dir, "local-state.json");
  const clock = { now: Date.parse("2026-12-26T07:00:00Z") };
  const start = (stopAfterPayment = false) => {
    const wallet = createWalletService({ store: createLocalWalletStore({ persistFilePath: join(dir, "wallets.json") }) });
    const store = createLocalServerStore({ persistFilePath: matchFile });
    const service = createServerTriviaService({
      dataset, wallet, now: () => clock.now,
      store: { ...store, clearMatchCoinsPending: async (id) => { if (stopAfterPayment) throw new Error("stopped"); await store.clearMatchCoinsPending(id); } },
    });
    return { wallet, store, service };
  };
  type Server = ReturnType<typeof start>;
  const play = async ({ service, store }: Server, matchId: string, until = 7) => {
    for (let i = (await store.getMatch(matchId))!.results.length; i < until; i += 1) {
      if (i > (await store.getMatch(matchId))!.currentPromptIndex) await service.advancePrompt(matchId, clientId);
      const match = (await store.getMatch(matchId))!;
      clock.now = match.previewEndsAtMs;
      const prompt = dataset.prompts.find((p) => p.id === match.promptIds[i])!;
      const rawInput = prompt.answers.find((a) => a.rarityTier === "tap_in")!.canonicalName;
      await service.evaluateAnswer(matchId, { promptId: prompt.id, rawInput }, clientId);
    }
  };
  const newMatch = async ({ service }: Server, mode: GameMode) => (await service.createMatch({ mode, clientId })).matchId;
  return { matchFile, start, play, newMatch };
}
const coins = async (s: { readonly wallet: { getWallet(id: string): Promise<{ readonly shoozCoins: number }> } }) => (await s.wallet.getWallet(clientId)).shoozCoins;

describe("a completion request that got lost", () => {
  it("still pays a Daily with every prompt answered in full, even when it is closed as a forfeit", async () => {
    const g = server();
    const s = g.start();
    const id = await g.newMatch(s, "daily");
    await g.play(s, id);
    expect((await s.service.completeMatch(id, { forfeit: true }, clientId)).summary.shoozCoinsEarned).toBe(107);
    expect(await coins(s)).toBe(407);
  });

  it("is settled once by the next wallet read, and never for a match that is still being played", async () => {
    const service = getServerTriviaService();
    const read = async () => {
      const response = await getWalletRoute(new NextRequest("http://local.invalid/api/wallet", { headers: { "x-shooz-client-id": clientId } }));
      return (await response.json()).wallet.shoozCoins as number;
    };
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-26T07:00:00Z") });
    const created = await service.createMatch({ mode: "casual", clientId });
    const { matchId, prompts } = created;
    let { previewEndsAtIso } = created;
    for (let i = 0; i < 7; i += 1) {
      vi.setSystemTime(Date.parse(previewEndsAtIso));
      const answers = dataset.prompts.find((p) => p.id === prompts[i]!.id)!.answers;
      await service.evaluateAnswer(matchId, { promptId: prompts[i]!.id, rawInput: answers.find((a) => a.rarityTier === "tap_in")!.canonicalName }, clientId);
      if (i < 6) {
        expect(await read()).toBe(300);
        ({ previewEndsAtIso } = await service.advancePrompt(matchId, clientId));
      }
    }
    expect(await read()).toBe(327);
    expect(await read()).toBe(327);
    expect((await service.completeMatch(matchId, {}, clientId)).summary.shoozCoinsEarned).toBe(27);
    expect(await read()).toBe(327);
  });

  it("settles a played Casual match with its real reward", async () => {
    const g = server();
    const s = g.start();
    await g.play(s, await g.newMatch(s, "casual"));
    const again = g.start();
    await again.service.settlePlayedMatches(clientId);
    await again.service.settlePlayedMatches(clientId);
    expect(await coins(again)).toBe(327);
  });
});

describe("a match left early", () => {
  it("pays its points once and stays out of the recent matches", async () => {
    const g = server();
    const s = g.start();
    const id = await g.newMatch(s, "casual");
    await g.play(s, id, 2);
    expect((await s.service.completeMatch(id, { forfeit: true }, clientId)).summary.shoozCoinsEarned).toBe(2);
    await s.service.completeMatch(id, { forfeit: true }, clientId);
    expect(await coins(s)).toBe(302);
    expect(await s.service.listRecentMatches(5, clientId)).toEqual([]);
  });
});

describe("a server that stops at a bad moment", () => {
  it("does not reopen a Daily that was already paid", async () => {
    const g = server();
    const s = g.start(true);
    const id = await g.newMatch(s, "daily");
    await g.play(s, id, 1);
    await s.service.completeMatch(id, { forfeit: true }, clientId);
    const again = g.start();
    expect((await again.service.getDailyStatus(clientId)).attempt?.summary?.shoozCoinsEarned).toBe(1);
    expect(await coins(again)).toBe(301);
    expect(await coins(again)).toBe(301);
  });

  it("pays one Daily a day even when the match file is lost", async () => {
    const g = server();
    const s = g.start();
    const first = await g.newMatch(s, "daily");
    await g.play(s, first);
    await s.service.completeMatch(first, {}, clientId);
    writeFileSync(g.matchFile, "{");
    const again = g.start();
    const second = await g.newMatch(again, "daily");
    await g.play(again, second);
    await again.service.completeMatch(second, {}, clientId);
    expect(await coins(again)).toBe(407);
  });
});

describe("pulls", () => {
  it("answers an old request again without spending, after many other pulls", async () => {
    const wallet = createWalletService({ store: createLocalWalletStore({ persistFilePath: null }), randomInt: () => 0 });
    await wallet.creditMatchCoins(clientId, "funds", 3000);
    const first = pullOnce();
    const { items } = await wallet.pull(clientId, first);
    for (let i = 0; i < 25; i += 1) await wallet.pull(clientId, pullOnce());
    const before = await wallet.getWallet(clientId);
    expect((await wallet.pull(clientId, first)).items).toEqual(items);
    expect(await wallet.getWallet(clientId)).toEqual(before);
  });

  it("keeps the coins once every skin is owned", async () => {
    const store = createLocalWalletStore({ persistFilePath: null });
    const wallet = createWalletService({ store, now: quietSeason, randomInt: (_, max) => max - 1 });
    await wallet.runDevAction(clientId, "add_coins");
    await store.updateWallet(clientId, (w) => ({
      wallet: { ...w!, ownedSkinIds: SKIN_ROSTER.filter((s) => s.rarity !== "UR" || s.isSeasonalChristmas).map((s) => s.id) }, value: null,
    }));
    const last = pullOnce();
    expect((await wallet.pull(clientId, last)).wallet.ownedSkinIds).toHaveLength(SKIN_ROSTER.length);
    const { shoozCoins } = await wallet.getWallet(clientId);
    await expect(wallet.pull(clientId, pullOnce())).rejects.toMatchObject({ code: "COLLECTION_COMPLETE" });
    expect((await wallet.pull(clientId, last)).items).toHaveLength(1);
    expect((await wallet.getWallet(clientId)).shoozCoins).toBe(shoozCoins);
  });
});
