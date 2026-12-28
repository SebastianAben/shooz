import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readOpenPull, writeOpenPull } from "@/components/tabs/openPull";
import { DEVICE_ID_COOKIE, type WalletView } from "@/contracts/gacha";
import {
  PLAYER_TAG_HEADER,
  WALLET_CACHE_STORAGE_KEY,
  clearPlayerBrowserData,
  createApiAccountRepository,
  createApiMatchRepository,
  createApiMatchSessionBridge,
  createApiTriviaRepository,
  createApiWalletRepository,
  getCurrentPlayerTag,
  resetClientIdentityForTesting,
  setCurrentPlayerTag,
  signOut,
  signOutEverywhere,
  subscribeIdentityEvents,
  type IdentityEvent,
} from "@/repositories/api";
import {
  DEVICE_ID_STORAGE_KEY,
  LOCAL_DAILY_PROGRESS_STORAGE_KEY,
  LOCAL_PREFERENCES_STORAGE_KEY,
  LOCAL_RECENT_MATCHES_STORAGE_KEY,
  LOCAL_REPORTS_STORAGE_KEY,
  getDeviceId,
} from "@/repositories/local";
import { COMPLETED_MATCH_STORAGE_PREFIX, PLAYER_TAG_STORAGE_KEY } from "@/repositories/local/storageKeys";

const DEVICE_1 = "11111111-1111-4111-8111-111111111111";
const DEVICE_2 = "22222222-2222-4222-8222-222222222222";
const TAG_GUEST = "pt_guest1111111111111111";
const TAG_ACCOUNT = "pt_acct22222222222222222";

const SAMPLE_WALLET: WalletView = {
  ownedSkinIds: ["skin-penguin", "skin-lion"],
  equippedSkinId: "skin-lion",
  shoozCoins: 750,
  gachaTickets: 2,
  jerseyShards: 120,
  pityByBanner: {},
};

function seedFullPlayerAndDeviceBrowserData(): void {
  localStorage.setItem(DEVICE_ID_STORAGE_KEY, DEVICE_1);
  localStorage.setItem(
    LOCAL_PREFERENCES_STORAGE_KEY,
    JSON.stringify({
      theme: "christmas",
      isMuted: true,
      equippedSkinId: "skin-lion",
      reducedMotion: true,
      goalSkinId: "skin-gorilla",
      updatedAtIso: "2026-12-28T00:00:00.000Z",
    })
  );
  localStorage.setItem(
    WALLET_CACHE_STORAGE_KEY,
    JSON.stringify({ playerTag: TAG_ACCOUNT, wallet: SAMPLE_WALLET })
  );
  localStorage.setItem(
    LOCAL_DAILY_PROGRESS_STORAGE_KEY,
    JSON.stringify({ version: 1, currentStreak: 4, bestStreak: 6, lastCompletedDateUtc: "2026-12-28", recentCasualPromptIds: [], completedByDateUtc: {} })
  );
  localStorage.setItem(LOCAL_RECENT_MATCHES_STORAGE_KEY, JSON.stringify([{ matchId: "m-1" }]));
  localStorage.setItem(`${COMPLETED_MATCH_STORAGE_PREFIX}m-1`, JSON.stringify({ matchId: "m-1" }));
  localStorage.setItem(`${COMPLETED_MATCH_STORAGE_PREFIX}m-2`, JSON.stringify({ matchId: "m-2" }));
  localStorage.setItem(LOCAL_REPORTS_STORAGE_KEY, JSON.stringify([{ matchId: "m-1", answer: "Pele" }]));
  localStorage.setItem(PLAYER_TAG_STORAGE_KEY, TAG_ACCOUNT);
  writeOpenPull(
    {
      request: {
        bannerId: "all-star-mix",
        count: 1,
        payWith: "shooz_coins",
        requestId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      },
      failed: true,
    },
    TAG_ACCOUNT
  );
}

describe("Client identity, player tagging, sign-out cleanup, GUEST_MOVED retry, and AccountRepository (S2, S4, S5, S8)", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    document.cookie = `${DEVICE_ID_COOKIE}=; path=/; max-age=0`;
    resetClientIdentityForTesting();
  });

  afterEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    document.cookie = `${DEVICE_ID_COOKIE}=; path=/; max-age=0`;
    resetClientIdentityForTesting();
    vi.restoreAllMocks();
  });

  it("remembers X-Shooz-Player-Tag from responses, sends it on mutations, and emits identity events (S4)", async () => {
    const events: IdentityEvent[] = [];
    const unsubscribe = subscribeIdentityEvents((ev) => events.push(ev));

    let sentTagOnMutation: string | null = null;
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      if (url === "/api/wallet") {
        return new Response(JSON.stringify({ wallet: SAMPLE_WALLET, banners: [] }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            [PLAYER_TAG_HEADER]: TAG_GUEST,
          },
        });
      }
      sentTagOnMutation = headers.get(PLAYER_TAG_HEADER);
      return new Response(
        JSON.stringify({ error: { code: "PLAYER_CHANGED", message: "Player changed." } }),
        { status: 409, headers: { "content-type": "application/json" } }
      );
    });

    const walletRepo = createApiWalletRepository({ fetchImpl, deviceId: () => DEVICE_1 });
    await walletRepo.getWallet();
    expect(getCurrentPlayerTag()).toBe(TAG_GUEST);

    await expect(walletRepo.equipSkin("skin-penguin")).rejects.toMatchObject({
      status: 409,
      code: "PLAYER_CHANGED",
    });
    expect(sentTagOnMutation).toBe(TAG_GUEST);
    expect(events.map((e) => e.code)).toContain("PLAYER_CHANGED");

    unsubscribe();
  });

  it("tags openPull and wallet cache by player and drops them for any other player, while keeping them on bring (S4)", async () => {
    setCurrentPlayerTag(TAG_GUEST);
    const pull = {
      request: {
        bannerId: "all-star-mix",
        count: 1 as const,
        payWith: "shooz_coins" as const,
        requestId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      },
      failed: true,
    };
    writeOpenPull(pull, TAG_GUEST);
    expect(readOpenPull(TAG_GUEST)).toEqual({ ...pull, playerTag: TAG_GUEST });

    // Same player (e.g. after bring): kept!
    expect(readOpenPull(TAG_GUEST)?.request.requestId).toBe(pull.request.requestId);

    // Different player: ignored and removed!
    expect(readOpenPull(TAG_ACCOUNT)).toBeNull();
    expect(readOpenPull(TAG_GUEST)).toBeNull();

    // Wallet cache tagged by player
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ wallet: SAMPLE_WALLET, banners: [] }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          [PLAYER_TAG_HEADER]: TAG_GUEST,
        },
      })
    );
    const walletRepo = createApiWalletRepository({ fetchImpl, deviceId: () => DEVICE_1 });
    await walletRepo.getWallet();
    expect(walletRepo.getCachedWallet()).toEqual(SAMPLE_WALLET);

    // Switch to another player -> cached wallet is ignored and removed
    setCurrentPlayerTag(TAG_ACCOUNT);
    expect(walletRepo.getCachedWallet()).toBeNull();
    expect(localStorage.getItem(WALLET_CACHE_STORAGE_KEY)).toBeNull();
  });

  it("rotates device ID and retries once on GUEST_MOVED without looping (S2)", async () => {
    localStorage.setItem(DEVICE_ID_STORAGE_KEY, DEVICE_1);
    const seenIds: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      const id = new Headers(init?.headers).get("x-shooz-client-id") ?? "";
      seenIds.push(id);
      if (seenIds.length === 1) {
        return new Response(
          JSON.stringify({ error: { code: "GUEST_MOVED", message: "Moved." } }),
          { status: 409, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ wallet: SAMPLE_WALLET, banners: [] }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          [PLAYER_TAG_HEADER]: "pt_newguest3333333333333",
        },
      });
    });

    const walletRepo = createApiWalletRepository({ fetchImpl });
    const result = await walletRepo.getWallet();
    expect(result).toEqual(SAMPLE_WALLET);
    expect(seenIds).toHaveLength(2);
    expect(seenIds[0]).toBe(DEVICE_1);
    expect(seenIds[1]).not.toBe(DEVICE_1);
    expect(getDeviceId()).toBe(seenIds[1]);

    // Never loops when the server returns GUEST_MOVED twice in a row
    const alwaysMovedFetch = vi.fn<typeof fetch>(async () =>
      new Response(
        JSON.stringify({ error: { code: "GUEST_MOVED", message: "Still moved." } }),
        { status: 409, headers: { "content-type": "application/json" } }
      )
    );
    const repo2 = createApiWalletRepository({ fetchImpl: alwaysMovedFetch });
    await expect(repo2.getWallet()).rejects.toMatchObject({
      status: 409,
      code: "GUEST_MOVED",
    });
    expect(alwaysMovedFetch).toHaveBeenCalledTimes(2);
  });

  it("never sends the pull or purchase of a moved guest again as a new guest", async () => {
    localStorage.setItem(DEVICE_ID_STORAGE_KEY, DEVICE_1);
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ error: { code: "GUEST_MOVED", message: "Moved." } }), {
        status: 409,
        headers: { "content-type": "application/json" },
      })
    );
    const repo = createApiWalletRepository({ fetchImpl });
    const requestId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    await expect(repo.pull({ bannerId: "all-star-mix", count: 1, payWith: "shooz_coins", requestId }))
      .rejects.toMatchObject({ code: "GUEST_MOVED" });
    await expect(repo.buyWithShards({ skinId: "skin-gorilla", requestId }))
      .rejects.toMatchObject({ code: "GUEST_MOVED" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(getDeviceId()).toBe(DEVICE_1);
  });

  it("sends an unfinished pull under the player who made it, also before the page knows who is playing", async () => {
    writeOpenPull({
      request: { bannerId: "all-star-mix", count: 1, payWith: "shooz_coins", requestId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" },
      failed: false,
    }, TAG_GUEST);
    setCurrentPlayerTag(null);
    const open = readOpenPull()!;
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      expect(new Headers(init?.headers).get(PLAYER_TAG_HEADER)).toBe(TAG_GUEST);
      return new Response(JSON.stringify({ error: { code: "PLAYER_CHANGED", message: "Changed." } }), {
        status: 409,
        headers: { "content-type": "application/json" },
      });
    });
    const repo = createApiWalletRepository({ fetchImpl, deviceId: () => DEVICE_1 });
    await expect(repo.pull(open.request, open.playerTag)).rejects.toMatchObject({ code: "PLAYER_CHANGED" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("takes the guest id another tab already chose instead of a third one", async () => {
    localStorage.setItem(DEVICE_ID_STORAGE_KEY, DEVICE_1);
    const other = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const seen: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      seen.push(new Headers(init?.headers).get("x-shooz-client-id") ?? "");
      if (seen.length > 1) return new Response(JSON.stringify({ wallet: SAMPLE_WALLET, banners: [] }), { status: 200 });
      localStorage.setItem(DEVICE_ID_STORAGE_KEY, other);
      return new Response(JSON.stringify({ error: { code: "GUEST_MOVED", message: "Moved." } }), { status: 409 });
    });
    await createApiWalletRepository({ fetchImpl }).getWallet();
    expect(seen).toEqual([DEVICE_1, other]);
  });

  it("signOut and signOutEverywhere clear all player data, keep device preferences and guest ID, and fail loudly if server is unreachable (S5, S8)", async () => {
    const bridge = createApiMatchSessionBridge();
    bridge.clientIdsByMatchId.set("m-1", DEVICE_1);
    seedFullPlayerAndDeviceBrowserData();
    setCurrentPlayerTag(TAG_ACCOUNT);

    // Server unreachable -> throws and does NOT wipe browser data
    const offlineFetch = vi.fn<typeof fetch>(async () => {
      throw new TypeError("Failed to fetch");
    });
    await expect(signOut({ fetchImpl: offlineFetch, bridge })).rejects.toThrow();
    expect(localStorage.getItem(WALLET_CACHE_STORAGE_KEY)).not.toBeNull();
    expect(readOpenPull(TAG_ACCOUNT)).not.toBeNull();
    expect(bridge.clientIdsByMatchId.size).toBe(1);

    // Working signOut -> calls server then wipes all player data
    const okFetch = vi.fn<typeof fetch>(async () =>
      Response.json({ success: true }, { status: 200 })
    );
    await signOut({ fetchImpl: okFetch, bridge });
    expect(okFetch).toHaveBeenCalledWith(
      "/api/auth/sign-out",
      expect.objectContaining({ method: "POST" })
    );

    expect(localStorage.getItem(WALLET_CACHE_STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(LOCAL_DAILY_PROGRESS_STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(LOCAL_RECENT_MATCHES_STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(`${COMPLETED_MATCH_STORAGE_PREFIX}m-1`)).toBeNull();
    expect(localStorage.getItem(`${COMPLETED_MATCH_STORAGE_PREFIX}m-2`)).toBeNull();
    expect(localStorage.getItem(LOCAL_REPORTS_STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(PLAYER_TAG_STORAGE_KEY)).toBeNull();
    expect(readOpenPull(null)).toBeNull();
    expect(bridge.clientIdsByMatchId.size).toBe(0);
    expect(getCurrentPlayerTag()).toBeNull();

    // Sound, theme, reducedMotion, and device guest ID MUST remain; goalSkinId & equippedSkinId cleared
    expect(localStorage.getItem(DEVICE_ID_STORAGE_KEY)).toBe(DEVICE_1);
    const prefs = JSON.parse(localStorage.getItem(LOCAL_PREFERENCES_STORAGE_KEY)!) as Record<string, unknown>;
    expect(prefs.theme).toBe("christmas");
    expect(prefs.isMuted).toBe(true);
    expect(prefs.reducedMotion).toBe(true);
    expect(prefs.goalSkinId).toBeUndefined();
    expect(prefs.equippedSkinId).toBeNull();

    // signOutEverywhere hits /api/account/sign-out-everywhere and cleans up too
    seedFullPlayerAndDeviceBrowserData();
    bridge.clientIdsByMatchId.set("m-2", DEVICE_1);
    const revokeFetch = vi.fn<typeof fetch>(async () =>
      Response.json({ ok: true }, { status: 200 })
    );
    await signOutEverywhere({ fetchImpl: revokeFetch, bridge });
    expect(revokeFetch).toHaveBeenCalledWith(
      "/api/account/sign-out-everywhere",
      expect.objectContaining({ method: "POST" })
    );
    expect(localStorage.getItem(WALLET_CACHE_STORAGE_KEY)).toBeNull();
    expect(bridge.clientIdsByMatchId.size).toBe(0);
    expect(localStorage.getItem(DEVICE_ID_STORAGE_KEY)).toBe(DEVICE_1);
  });

  it("cleans guest data on non-bring login (fresh start and returning account getAccount), keeps openPull and rotates deviceId on bring (S2, S5, S8)", async () => {
    const bridge = createApiMatchSessionBridge();

    // 1. Returning account login detected via getAccount() returning a different player tag
    seedFullPlayerAndDeviceBrowserData();
    localStorage.setItem(PLAYER_TAG_STORAGE_KEY, TAG_GUEST);
    writeOpenPull(
      {
        request: {
          bannerId: "all-star-mix",
          count: 1,
          payWith: "shooz_coins",
          requestId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        },
        failed: false,
      },
      TAG_GUEST
    );
    bridge.clientIdsByMatchId.set("guest-match", DEVICE_1);

    const accountRepo = createApiAccountRepository({
      bridge,
      fetchImpl: vi.fn<typeof fetch>(async (input) => {
        const url = String(input);
        if (url === "/api/account") {
          return new Response(
            JSON.stringify({
              accountsEnabled: true,
              signedIn: true,
              setupNeeded: false,
              displayName: "Striker99",
              nextNameChangeAtIso: null,
            }),
            {
              status: 200,
              headers: {
                "content-type": "application/json",
                [PLAYER_TAG_HEADER]: TAG_ACCOUNT,
              },
            }
          );
        }
        throw new Error(`Unexpected URL: ${url}`);
      }),
    });

    const status = await accountRepo.getAccount();
    expect(status).toMatchObject({ signedIn: true, setupNeeded: false, displayName: "Striker99" });
    expect(localStorage.getItem(LOCAL_DAILY_PROGRESS_STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(WALLET_CACHE_STORAGE_KEY)).toBeNull();
    expect(readOpenPull(TAG_ACCOUNT)).toBeNull();
    expect(bridge.clientIdsByMatchId.size).toBe(0);
    expect(localStorage.getItem(DEVICE_ID_STORAGE_KEY)).toBe(DEVICE_1);

    // 2. start({ choice: "bring" }) keeps openPull and rotates deviceId
    resetClientIdentityForTesting();
    localStorage.clear();
    sessionStorage.clear();
    localStorage.setItem(DEVICE_ID_STORAGE_KEY, DEVICE_1);
    localStorage.setItem(PLAYER_TAG_STORAGE_KEY, TAG_GUEST);
    setCurrentPlayerTag(TAG_GUEST);
    const openPull = {
      request: {
        bannerId: "all-star-mix",
        count: 1 as const,
        payWith: "shooz_coins" as const,
        requestId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      },
      failed: true,
    };
    writeOpenPull(openPull, TAG_GUEST);

    const bringRepo = createApiAccountRepository({
      bridge,
      fetchImpl: vi.fn<typeof fetch>(async () =>
        new Response(
          JSON.stringify({ ok: true, choice: "bring", displayName: "Keeper_77" }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
              [PLAYER_TAG_HEADER]: TAG_GUEST,
            },
          }
        )
      ),
    });

    const started = await bringRepo.start({ choice: "bring", displayName: "Keeper_77" });
    expect(started).toEqual({ ok: true, choice: "bring", displayName: "Keeper_77" });
    expect(localStorage.getItem(DEVICE_ID_STORAGE_KEY)).not.toBe(DEVICE_1);
    expect(readOpenPull(TAG_GUEST)).toEqual({ ...openPull, playerTag: TAG_GUEST });

    // 3. start({ choice: "fresh" }) wipes guest local data and keeps guest deviceId
    resetClientIdentityForTesting();
    seedFullPlayerAndDeviceBrowserData();
    localStorage.setItem(DEVICE_ID_STORAGE_KEY, DEVICE_2);
    const freshRepo = createApiAccountRepository({
      bridge,
      fetchImpl: vi.fn<typeof fetch>(async () =>
        new Response(
          JSON.stringify({ ok: true, choice: "fresh", displayName: "Volley88" }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
              [PLAYER_TAG_HEADER]: TAG_ACCOUNT,
            },
          }
        )
      ),
    });
    await freshRepo.start({ choice: "fresh", displayName: "Volley88" });
    expect(localStorage.getItem(DEVICE_ID_STORAGE_KEY)).toBe(DEVICE_2);
    expect(localStorage.getItem(LOCAL_DAILY_PROGRESS_STORAGE_KEY)).toBeNull();
    expect(readOpenPull(TAG_ACCOUNT)).toBeNull();
  });

  it("supports startGoogleSignIn, changeName, and deleteAccount in AccountRepository (S8)", async () => {
    const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      calls.push({
        url,
        method: init?.method,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      if (url === "/api/auth/sign-in/social") {
        return Response.json({ url: "https://accounts.google.com/o/oauth2/auth?state=xyz" });
      }
      if (url === "/api/account/name") {
        return Response.json({
          ok: true,
          displayName: "Trivela_10",
          nextNameChangeAtIso: "2027-01-27T00:00:00.000Z",
        });
      }
      if (url === "/api/account/delete") {
        return Response.json({ ok: true });
      }
      throw new Error(`Unexpected ${url}`);
    });

    const repo = createApiAccountRepository({ fetchImpl });
    const redirectUrl = await repo.startGoogleSignIn("/locker");
    expect(redirectUrl).toBe("https://accounts.google.com/o/oauth2/auth?state=xyz");

    const renamed = await repo.changeName("Trivela_10");
    expect(renamed.displayName).toBe("Trivela_10");

    seedFullPlayerAndDeviceBrowserData();
    await repo.deleteAccount({ displayName: "Trivela_10" });
    expect(localStorage.getItem(WALLET_CACHE_STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(DEVICE_ID_STORAGE_KEY)).toBe(DEVICE_1);

    expect(calls.map((c) => c.url)).toEqual([
      "/api/auth/sign-in/social",
      "/api/account/name",
      "/api/account/delete",
    ]);
  });

  it("exposes clearPlayerBrowserData and retries GUEST_MOVED once in match and trivia repos", async () => {
    localStorage.setItem(DEVICE_ID_STORAGE_KEY, DEVICE_1);
    let attempts = 0;
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      attempts += 1;
      if (attempts === 1) {
        return Response.json(
          { error: { code: "GUEST_MOVED", message: "Moved." } },
          { status: 409 }
        );
      }
      return Response.json({
        serverDailyDateUtc: "2026-12-28",
        dailyNumber: 10,
        nextResetAtUtcIso: "2026-12-29T00:00:00.000Z",
        attempt: null,
      });
    });

    const triviaRepo = createApiTriviaRepository({ fetchImpl });
    const matchRepo = createApiMatchRepository({ fetchImpl });
    const daily = await triviaRepo.getDailyStatus();
    expect(daily.dailyNumber).toBe(10);
    expect(attempts).toBe(2);
    expect(getDeviceId()).not.toBe(DEVICE_1);

    clearPlayerBrowserData();
    expect(matchRepo.getMatchTiming("none")).toBeNull();
  });
});
