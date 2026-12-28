import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LeaderboardId, LeaderboardPage as Page, LeaderboardRow } from "@/contracts/leaderboards";
import { ApiRequestError } from "@/repositories/api";
import { LeaderboardPage } from "@/components/leaderboard/LeaderboardPage";

const row = (rank: number, extra: Partial<LeaderboardRow> = {}): LeaderboardRow => ({
  rank,
  displayName: `Player_${rank}`,
  equippedSkinId: "skin-bear",
  division: "pro",
  score: 1000 - rank,
  detail: 5,
  isMe: false,
  ...extra,
});

const page = (board: LeaderboardId, extra: Partial<Page> = {}): Page => ({
  board,
  period: "2026-12-29",
  resetsAtIso: null,
  rows: [row(1), row(2)],
  me: null,
  totalPlayers: 2,
  nextOffset: null,
  viewer: { signedIn: true, rankedMatches: 12 },
  ...extra,
});

afterEach(cleanup);

async function open(getPage: (board: LeaderboardId, offset?: number) => Promise<Page>, onSignIn?: () => void) {
  render(<LeaderboardPage repo={{ getPage }} skins={[]} onSignIn={onSignIn} />);
  await act(async () => {});
}
const names = () => [...screen.getByTestId("board-rows").querySelectorAll("li")].map((li) => li.textContent);

describe("Leaderboard page", () => {
  it("shows the own place apart only when it is not in the list", async () => {
    await open(async (board) => page(board, { me: row(40, { displayName: "Me_40", isMe: true }) }));
    expect(screen.getByTestId("board-me").textContent).toContain("Me_40");
    cleanup();
    await open(async (board) => page(board, { rows: [row(1, { isMe: true })], me: row(1, { isMe: true }) }));
    expect(screen.queryByTestId("board-me")).toBeNull();
  });

  it("adds the next page and lists a player who moved only once", async () => {
    await open(async (board, offset = 0) =>
      offset === 0
        ? page(board, { nextOffset: 2, totalPlayers: 4 })
        : page(board, { rows: [row(3, { displayName: "Player_2" }), row(4)], totalPlayers: 4 })
    );
    await act(async () => fireEvent.click(screen.getByText("Show more")));
    expect(names().map((text) => text!.match(/Player_\d/)![0])).toEqual(["Player_1", "Player_2", "Player_4"]);
    expect(screen.queryByText("Show more")).toBeNull();
  });

  it("shows the new own place when somebody passed the player between two pages", async () => {
    await open(async (board, offset = 0) =>
      offset === 0
        ? page(board, { rows: [row(1, { displayName: "Me", isMe: true }), row(2)], me: row(1, { displayName: "Me", isMe: true }), nextOffset: 2 })
        : page(board, { rows: [row(3), row(4)], me: row(2, { displayName: "Me", isMe: true }) })
    );
    await act(async () => fireEvent.click(screen.getByText("Show more")));
    expect(names().some((text) => text!.includes("Me"))).toBe(false);
    expect(screen.getByTestId("board-me").textContent).toMatch(/^2.*Me/);
  });

  it("goes over to the new day by itself, also with a clock that is a little fast", async () => {
    vi.useFakeTimers();
    const midnight = Date.parse("2026-12-30T00:00:00.000Z");
    vi.setSystemTime(midnight - 90_000);
    const getPage = vi.fn(async (board: LeaderboardId) =>
      Date.now() - 30_000 < midnight
        ? page(board, { resetsAtIso: "2026-12-30T00:00:00.000Z" })
        : page(board, { period: "2026-12-30", resetsAtIso: "2026-12-31T00:00:00.000Z", rows: [row(1, { displayName: "New_day" })] })
    );
    await open(getPage);
    expect(screen.getByTestId("board-count").textContent).toContain("2m left");
    for (let i = 0; i < 9; i += 1) await act(() => vi.advanceTimersByTimeAsync(20_000));
    expect(names()[0]).toContain("New_day");
    expect(screen.getByTestId("board-count").textContent).toMatch(/2[34]h/);
    vi.useRealTimers();
  });

  it("opens with the ranking that was asked for", async () => {
    const getPage = vi.fn(async (board: LeaderboardId) => page(board));
    render(<LeaderboardPage repo={{ getPage }} skins={[]} initialBoard="weekly" />);
    await act(async () => {});
    expect(getPage).toHaveBeenCalledExactlyOnceWith("weekly");
  });

  it("starts again when a new day began before the next page", async () => {
    const getPage = vi.fn(async (board: LeaderboardId, offset = 0) =>
      offset > 0 || getPage.mock.calls.length > 1
        ? page(board, { period: "2026-12-30", rows: [row(1, { displayName: "New_day" })] })
        : page(board, { nextOffset: 2 })
    );
    await open(getPage);
    await act(async () => fireEvent.click(screen.getByText("Show more")));
    expect(names()).toHaveLength(1);
    expect(names()[0]).toContain("New_day");
  });

  it("ignores a slow answer for a tab that was left", async () => {
    let answerDaily: (value: Page) => void = () => {};
    await open((board) =>
      board === "daily"
        ? new Promise<Page>((resolve) => { answerDaily = resolve; })
        : Promise.resolve(page(board, { rows: [row(1, { displayName: "Weekly_1" })] }))
    );
    await act(async () => fireEvent.click(screen.getByText("Weekly")));
    await act(async () => answerDaily(page("daily", { rows: [row(1, { displayName: "Daily_1" })] })));
    expect(names()[0]).toContain("Weekly_1");
  });

  it("tells a player what is missing for a place, and lets a guest sign in", async () => {
    await open(async (board) => page(board, { viewer: { signedIn: true, rankedMatches: 7 } }));
    await act(async () => fireEvent.click(screen.getByText("Global")));
    expect(screen.getByText(/7 of 10 Ranked matches played/)).toBeTruthy();
    cleanup();
    const onSignIn = vi.fn();
    await open(async (board) => page(board, { viewer: { signedIn: false, rankedMatches: 0 } }), onSignIn);
    fireEvent.click(screen.getByText("Sign in to get a place"));
    expect(onSignIn).toHaveBeenCalledOnce();
  });

  it("says that rankings are off instead of offering another try", async () => {
    await open(async () => {
      throw new ApiRequestError(503, "RANKINGS_OFF", "off");
    });
    expect(screen.getByText("Rankings are offline right now.")).toBeTruthy();
    expect(screen.queryByText("Try again")).toBeNull();
  });

  it("offers another try after an error, and says when nobody is there yet", async () => {
    let broken = true;
    await open(async (board) => {
      if (broken) throw new Error("offline");
      return page(board, { rows: [], totalPlayers: 0 });
    });
    expect(screen.getByRole("alert")).toBeTruthy();
    broken = false;
    // The tab that is open already is a second way to try again.
    await act(async () => fireEvent.click(screen.getByText("Daily")));
    expect(screen.getByText(/Be the first/)).toBeTruthy();
  });
});
