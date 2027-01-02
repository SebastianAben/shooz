// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ShoozShell } from "@/components/shell/ShoozShell";
import type { AccountProfile, AccountRepository, AccountStatus } from "@/contracts/account";
import type { RankedStatus } from "@/contracts/ranked";
import { ApiRequestError, emitIdentityEvent, resetClientIdentityForTesting } from "@/repositories/api";
import { createLocalDailyProgressRepository, createLocalMatchRepository, createLocalTriviaRepository } from "@/repositories/local";
import { createMemoryWallet } from "../helpers/memoryWallet";

vi.mock("@/components/stage/PixelStadiumStage", () => ({ PixelStadiumStage: () => null }));

const TODAY = "2026-12-28";
const GUEST: AccountStatus = { accountsEnabled: true, signedIn: false };
const PLAYER: AccountStatus = {
  accountsEnabled: true, signedIn: true, setupNeeded: false, displayName: "Nutmeg_77", nextNameChangeAtIso: null,
};
const SETUP: AccountStatus = {
  accountsEnabled: true, signedIn: true, setupNeeded: true, suggestedDisplayName: "Volley123",
  guest: { shoozCoins: 1240, gachaTickets: 1, jerseyShards: 180, ownedSkinIds: ["skin-penguin", "skin-samba-star"], equippedSkinId: "skin-penguin" },
};
const PROFILE: AccountProfile = {
  playingSinceIso: "2026-12-01T10:00:00.000Z",
  streak: { current: 6, best: 11 },
  matchesPlayed: 48,
  bestDailyScore: 3150,
  bestCasualScore: null,
  goals: { tap_in: 64, inside_box: 51, outside_box: 38, screamer: 17, half_field: 5 },
  ranked: { rating: 1180, division: "semi_pro", bestDivision: "pro", matchesPlayed: 21, badges: [{ division: "amateur", weeks: 1 }, { division: "pro", weeks: 3 }] },
};
const refuse = (status: number, code: string) => new ApiRequestError(status, code, code);

function mount(status: AccountStatus | Error, props: Partial<Parameters<typeof ShoozShell>[0]> = {}) {
  const wallet = createMemoryWallet({ shoozCoins: 1240 });
  const navigate = vi.fn();
  const accountRepo = {
    getAccount: vi.fn<AccountRepository["getAccount"]>(async () => {
      if (status instanceof Error) throw status;
      return status;
    }),
    getProfile: vi.fn<AccountRepository["getProfile"]>(async () => PROFILE),
    startGoogleSignIn: vi.fn<AccountRepository["startGoogleSignIn"]>(async () => "https://accounts.google.com/x"),
    start: vi.fn<AccountRepository["start"]>(async ({ choice, displayName }) => ({ ok: true, choice, displayName })),
    changeName: vi.fn<AccountRepository["changeName"]>(async (displayName) => ({ ok: true, displayName, nextNameChangeAtIso: "2027-01-27T00:00:00.000Z" })),
    signOut: vi.fn<AccountRepository["signOut"]>(async () => {}),
    signOutEverywhere: vi.fn<AccountRepository["signOutEverywhere"]>(async () => {}),
    deleteAccount: vi.fn<AccountRepository["deleteAccount"]>(async () => {}),
  };
  render(
    <ShoozShell
      initialTheme="matchday" initialMotionPreference="reduce" accountsEnabled
      accountRepo={accountRepo} walletRepo={wallet.repo} navigate={navigate}
      nowFn={() => Date.parse(`${TODAY}T12:00:00.000Z`)} {...props}
    />
  );
  return { accountRepo, wallet, navigate };
}
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });

beforeEach(() => {
  resetClientIdentityForTesting();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "offline" }, { status: 503 })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("asks nothing and shows no button on a server without accounts", async () => {
  const { accountRepo, wallet } = mount(GUEST, { accountsEnabled: false });
  await waitFor(() => expect(wallet.repo.getWallet).toHaveBeenCalled());
  expect(accountRepo.getAccount).not.toHaveBeenCalled();
  expect(screen.queryByTestId("header-account")).toBeNull();
});

it("a guest signs in from the top bar and can go on without it", async () => {
  const { navigate, wallet } = mount(GUEST);
  await waitFor(() => expect(wallet.repo.getWallet).toHaveBeenCalled());
  press("Sign in");
  press("Not now");
  expect(screen.queryByRole("dialog")).toBeNull();
  press("Sign in");
  press("Continue with Google");
  await waitFor(() => expect(navigate).toHaveBeenCalledWith("https://accounts.google.com/x"));
});

it("a new account chooses before the wallet is asked for", async () => {
  const { accountRepo, wallet } = mount(SETUP);
  const dialog = within(await screen.findByRole("dialog"));
  expect(dialog.getByTestId("setup-collection").textContent).toContain("1,240");
  // The keyboard of a phone would cover the choice.
  expect(document.activeElement?.tagName).not.toBe("INPUT");
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.getByRole("dialog")).toBeTruthy();
  expect(wallet.repo.getWallet).not.toHaveBeenCalled();

  accountRepo.start.mockRejectedValueOnce(refuse(409, "NAME_TAKEN"));
  press("Bring it");
  expect((await dialog.findByRole("alert")).textContent).toMatch(/taken/);
  expect(wallet.repo.getWallet).not.toHaveBeenCalled();

  fireEvent.change(dialog.getByLabelText("Your player name"), { target: { value: "Nutmeg_77" } });
  press("Bring it");
  await waitFor(() => expect(wallet.repo.getWallet).toHaveBeenCalled());
  expect(accountRepo.start).toHaveBeenLastCalledWith({ choice: "bring", displayName: "Nutmeg_77" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByRole("button", { name: "Your profile: Nutmeg_77" })).toBeTruthy();
});

it("a wrong name never reaches the server, and a device without progress only asks for a name", async () => {
  const { accountRepo } = mount({ ...SETUP, guest: null } as AccountStatus);
  const field = await screen.findByLabelText("Your player name");
  expect(screen.queryByRole("button", { name: "Bring it" })).toBeNull();
  fireEvent.change(field, { target: { value: "no spaces!" } });
  press("Start playing");
  expect((await screen.findByRole("alert")).textContent).toMatch(/3 to 16/);
  expect(accountRepo.start).not.toHaveBeenCalled();
  fireEvent.change(field, { target: { value: "Volley123" } });
  press("Start playing");
  await waitFor(() => expect(accountRepo.start).toHaveBeenCalledWith({ choice: "fresh", displayName: "Volley123" }));
});

it("an ended session asks to sign in again instead of playing on as a guest", async () => {
  const { accountRepo, navigate, wallet } = mount(refuse(401, "SIGN_IN_AGAIN"));
  await screen.findByText("Sign in again");
  await settle();
  expect(wallet.repo.getWallet).not.toHaveBeenCalled();
  accountRepo.signOut.mockRejectedValueOnce(new TypeError("offline"));
  press("Play as a guest");
  expect((await screen.findByRole("alert")).textContent).toMatch(/could not be reached/);
  expect(navigate).not.toHaveBeenCalled();
  press("Play as a guest");
  await waitFor(() => expect(navigate).toHaveBeenCalledWith("/?account=signed-out"));
});

it("says so when another tab changed the player", async () => {
  const { navigate } = mount(PLAYER);
  await screen.findByRole("button", { name: "Your profile: Nutmeg_77" });
  act(() => emitIdentityEvent({ code: "PLAYER_CHANGED" }));
  press("Continue");
  expect(navigate).toHaveBeenCalledWith("/");
});

it("without a connection the game goes on with the last copy", async () => {
  const { wallet } = mount(new TypeError("offline"));
  await waitFor(() => expect(wallet.repo.getWallet).toHaveBeenCalled());
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("explains why Google sent the player back, once", async () => {
  window.history.replaceState(null, "", "/?debug=0&error=email_not_found");
  mount(GUEST);
  expect((await screen.findByRole("alert")).textContent).toMatch(/did not send an email/);
  expect(window.location.search).toBe("?debug=0");
});

it("shows the profile and changes the name", async () => {
  const { accountRepo } = mount(PLAYER);
  fireEvent.click(await screen.findByRole("button", { name: "Your profile: Nutmeg_77" }));
  await screen.findByText("Playing since 1 Dec 2026");
  const page = within(screen.getByRole("region", { name: "Nutmeg_77" }));
  expect(page.getByText("Best Daily").parentElement!.textContent).toContain("3,150");
  const ranked = page.getByTestId("profile-ranked").textContent;
  expect(ranked).toContain("Semi-Pro");
  expect(ranked).toContain("Best: Pro");
  expect(ranked).toContain("1,180");
  expect(within(page.getByRole("list", { name: "Weekly badges" })).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["Pro: ×3", "Amateur: ×1"]);
  expect(page.getByText("Best Casual").parentElement!.textContent).toContain("–");
  expect(page.getByText("Half Field Shot").parentElement!.textContent).toContain("5");
  press("Change name");
  fireEvent.change(screen.getByLabelText("New name"), { target: { value: "Libero_9" } });
  press("Save name");
  await screen.findByRole("region", { name: "Libero_9" });
  expect(accountRepo.changeName).toHaveBeenCalledWith("Libero_9");
  press("Change name");
  expect(screen.getByRole("dialog").textContent).toContain("27 Jan 2027");
});

it("deletes only after the name is typed, and asks for a new sign-in when the last one is old", async () => {
  const { accountRepo, navigate } = mount(PLAYER);
  fireEvent.click(await screen.findByRole("button", { name: "Your profile: Nutmeg_77" }));
  press("Delete account");
  const dialog = within(screen.getByRole("dialog"));
  const remove = dialog.getByRole<HTMLButtonElement>("button", { name: "Delete account" });
  expect(remove.disabled).toBe(true);
  fireEvent.change(dialog.getByLabelText("Type Nutmeg_77 to confirm"), { target: { value: "nutmeg_77" } });
  accountRepo.deleteAccount.mockRejectedValueOnce(refuse(403, "RECENT_SIGN_IN_NEEDED"));
  fireEvent.click(remove);
  await screen.findByText("Sign in again first");
  press("Continue with Google");
  await waitFor(() => expect(accountRepo.startGoogleSignIn).toHaveBeenCalledWith("/?account=confirm-delete"));
  expect(navigate).not.toHaveBeenCalledWith("/?account=deleted");
});

it("comes back to the delete question after that sign-in", async () => {
  window.history.replaceState(null, "", "/?account=confirm-delete");
  const { navigate } = mount(PLAYER);
  fireEvent.change(await screen.findByLabelText("Type Nutmeg_77 to confirm"), { target: { value: "Nutmeg_77" } });
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete account" }));
  await waitFor(() => expect(navigate).toHaveBeenCalledWith("/?account=deleted"));
});

it("the server's streak replaces the one in the browser", async () => {
  const daily = createLocalDailyProgressRepository();
  localStorage.setItem("shooz:daily_progress:v1", JSON.stringify({
    version: 1, currentStreak: 99, bestStreak: 99, lastCompletedDateUtc: "2026-12-27", recentCasualPromptIds: [], completedByDateUtc: {},
  }));
  const getDailyStatus = async () => ({
    serverDailyDateUtc: TODAY, dailyNumber: 28, nextResetAtUtcIso: "2026-12-29T00:00:00.000Z", attempt: null,
    streak: { currentStreak: 3, bestStreak: 5, lastCompletedDateUtc: "2026-12-27" },
  });
  mount(GUEST, { dailyProgressRepo: daily, triviaRepo: { getDailyStatus } as never });
  const card = await screen.findByTestId("mode-card-daily");
  await waitFor(() => expect(card.textContent).toMatch(/\b3\b/));
  expect(card.textContent).not.toContain("99");
});

describe("the message about the last Ranked week", () => {
  const news = {
    latest: { weekId: "2026-W52", place: 12, players: 340, weeklyScore: 1350, division: "semi_pro" as const, tickets: 3 },
    rewardedWeeks: 1,
    totalTickets: 3,
  };
  const status = (withNews: boolean): RankedStatus => ({
    open: true, weekId: "2026-W53", weekEndsAtIso: "2027-01-04T00:00:00.000Z", rating: 1180, division: "semi_pro", bestDivision: "pro",
    matchesUsed: 0, matchesLeft: 15, weeklyScore: 0, countedScores: [], openMatchId: null, news: withNews ? news : null,
  });

  it("comes once, says the place and the tickets, and tells the server that it was read", async () => {
    let read = false;
    const rankedRepo = {
      getStatus: vi.fn(async () => status(!read)),
      markNewsSeen: vi.fn(async () => {
        read = true;
      }),
    };
    mount(PLAYER, { rankedRepo });
    const message = await screen.findByTestId("weekly-reward");
    expect(message.textContent).toContain("12 of 340");
    expect(message.textContent).toContain("+3 Gacha Tickets");
    press("Later");
    await waitFor(() => expect(screen.queryByTestId("weekly-reward")).toBeNull());
    expect(rankedRepo.markNewsSeen).toHaveBeenCalledExactlyOnceWith("2026-W52");
  });

  it("comes when the player returns to the lobby after the week was closed", async () => {
    let closed = false;
    const rankedRepo = { getStatus: vi.fn(async () => status(closed)), markNewsSeen: vi.fn(async () => {}) };
    mount(PLAYER, { rankedRepo });
    fireEvent.click(await screen.findByRole("button", { name: "Your profile: Nutmeg_77" }));
    await screen.findByText("Playing since 1 Dec 2026");
    closed = true;
    press("Back to main menu");
    expect(await screen.findByTestId("weekly-reward")).toBeTruthy();
  });

  it("does not credit the last week with tickets of an earlier one", async () => {
    const latest = { ...news.latest, tickets: 0 };
    const answer = { ...status(true), news: { latest, rewardedWeeks: 1, totalTickets: 3 } } as RankedStatus;
    mount(PLAYER, { rankedRepo: { getStatus: async () => answer, markNewsSeen: async () => {} } });
    const text = (await screen.findByTestId("weekly-reward")).textContent;
    expect(text).toContain("+3 Gacha Tickets");
    expect(text).toContain("From an earlier week.");
    expect(text).toContain("Finish 5 Ranked matches in a week");
  });

  it("stays away after it was read, also when the server did not hear it", async () => {
    const rankedRepo = {
      getStatus: vi.fn(async () => status(true)),
      markNewsSeen: vi.fn(async () => {
        throw new Error("offline");
      }),
    };
    mount(PLAYER, { rankedRepo });
    await screen.findByTestId("weekly-reward");
    press("Later");
    await waitFor(() => expect(screen.queryByTestId("weekly-reward")).toBeNull());
    fireEvent(document, new Event("visibilitychange"));
    await waitFor(() => expect(rankedRepo.getStatus).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId("weekly-reward")).toBeNull();
  });
});

it("keeps keys out of the match while a question about the account lies over it", async () => {
  const triviaRepo = createLocalTriviaRepository();
  mount(PLAYER, { triviaRepo, matchRepo: createLocalMatchRepository(triviaRepo), rankedRepo: { getStatus: () => new Promise(() => {}), markNewsSeen: async () => {} } });
  await screen.findByRole("button", { name: "Your profile: Nutmeg_77" });
  fireEvent.click(screen.getByTestId("kick-off-button"));
  const input = (await screen.findByRole("combobox", {}, { timeout: 8000 })) as HTMLInputElement;
  await waitFor(() => expect(input.getAttribute("aria-disabled")).toBeNull(), { timeout: 8000 });
  input.blur();
  act(() => emitIdentityEvent({ code: "PLAYER_CHANGED" }));
  await screen.findByRole("dialog");
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "k" });
  expect(input.value).toBe("");
  expect(document.activeElement).not.toBe(input);
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
}, 20_000);
