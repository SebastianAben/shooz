import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RANKED_DIVISIONS } from "@/contracts/leaderboard";
import type { RankedMatchResult, RankedStatus } from "@/contracts/ranked";
import { MatchMenuSheet } from "@/components/match/MatchMenuSheet";
import { PlayLobby } from "@/components/match/PlayLobby";
import { DIVISION_BADGE_ART } from "@/components/ranked/divisionBadgeArt";
import { RankedResult } from "@/components/ranked/RankedResult";
import { formatTimeLeft, getDivisionProgress } from "@/components/ranked/rankedText";

const NOW = Date.parse("2026-12-30T20:00:00Z");
const OPEN: Extract<RankedStatus, { open: true }> = {
  open: true,
  weekId: "2026-W53",
  weekEndsAtIso: "2027-01-04T00:00:00.000Z",
  rating: 938,
  division: "amateur",
  bestDivision: "amateur",
  matchesUsed: 4,
  matchesLeft: 11,
  weeklyScore: 1350,
  countedScores: [400, 350, 300, 300],
  openMatchId: null,
  news: null,
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function lobby(status: RankedStatus | null) {
  const calls = { onKickOff: vi.fn(), onRankedSignIn: vi.fn(), onPlayCasualFromDaily: vi.fn() };
  render(
    <PlayLobby
      selectedMode="ranked"
      onSelectMode={() => {}}
      equippedSkin={null}
      dailyResetAtIso="2026-12-31T00:00:00.000Z"
      rankedStatus={status}
      isStarting={false}
      isPracticeBuild={false}
      {...calls}
    />
  );
  return { ...calls, cta: screen.getByTestId("kick-off-button") };
}

describe("Ranked in the lobby", () => {
  it("shows division, rating, weekly score and matches left, and starts a match", () => {
    const { cta, onKickOff } = lobby(OPEN);
    const card = screen.getByTestId("mode-card-ranked");
    expect(card.textContent).toContain("Amateur");
    expect(screen.getByTestId("ranked-rating").textContent).toBe("938");
    expect(card.textContent).toContain("162 to Semi-Pro");
    expect(screen.getByTestId("ranked-weekly").textContent).toBe("1,350 pts");
    expect(screen.getByTestId("ranked-matches-left").textContent).toBe("11 of 15 matches left · New week in 4d 4h");
    expect(cta.textContent).toBe("Play Ranked");
    fireEvent.click(cta);
    expect(onKickOff).toHaveBeenCalledOnce();
  });

  it("asks a guest to sign in and never starts a match for him", () => {
    const { cta, onKickOff, onRankedSignIn } = lobby({ open: false, reason: "sign_in" });
    expect(cta.textContent).toBe("Sign in to play Ranked");
    fireEvent.click(cta);
    expect(onRankedSignIn).toHaveBeenCalledOnce();
    expect(onKickOff).not.toHaveBeenCalled();
  });

  it.each([
    ["all matches are played", { ...OPEN, matchesUsed: 15, matchesLeft: 0 }],
    ["the server has no accounts", { open: false, reason: "accounts_off" }],
  ] as const)("offers Casual when %s", (_, status) => {
    const { cta, onKickOff, onPlayCasualFromDaily } = lobby(status);
    expect(cta.textContent).toBe("Play Casual");
    fireEvent.click(cta);
    expect(onPlayCasualFromDaily).toHaveBeenCalledOnce();
    expect(onKickOff).not.toHaveBeenCalled();
  });

  it("resumes an open match, also when it was the last one of the week", () => {
    const { cta, onKickOff } = lobby({ ...OPEN, matchesUsed: 15, matchesLeft: 0, openMatchId: "fk-ranked-1" });
    expect(cta.textContent).toBe("Resume Ranked");
    fireEvent.click(cta);
    expect(onKickOff).toHaveBeenCalledOnce();
  });
});

describe("Ranked on Full Time", () => {
  const result: RankedMatchResult = {
    weekId: "2026-W53",
    ratingBefore: 1080,
    ratingAfter: 1133,
    divisionBefore: "amateur",
    divisionAfter: "semi_pro",
    weeklyScoreBefore: 1350,
    weeklyScoreAfter: 1470,
    matchesLeft: 10,
  };

  it("keeps the old badge until the bar has run, then promotes", () => {
    const { container } = render(<RankedResult result={result} reducedMotion={false} />);
    const badge = () => container.querySelector("svg")!.getAttribute("data-division");
    expect(badge()).toBe("amateur");
    act(() => vi.advanceTimersByTime(1000));
    expect(badge()).toBe("semi_pro");
    expect(screen.getByTestId("ranked-promoted").textContent).toBe("Promoted to Semi-Pro!");
    expect(screen.getByTestId("ranked-result-change").textContent).toContain("+53");
    expect(screen.getByTestId("ranked-result-weekly").textContent).toBe("1,470 pts +120");
  });

  it("shows the end at once with reduced motion, and says calmly when a player goes down", () => {
    const { container } = render(
      <RankedResult
        reducedMotion
        result={{ ...result, divisionAfter: "sunday_league", ratingAfter: 690, weeklyScoreAfter: 1350 }}
      />
    );
    expect(container.querySelector("svg")!.getAttribute("data-division")).toBe("sunday_league");
    expect(screen.getByTestId("ranked-relegated").textContent).toBe("Now in Sunday League");
    expect(screen.getByTestId("ranked-result-change").textContent).toContain("−390");
    expect(screen.getByTestId("ranked-result-weekly").textContent).toContain("unchanged");
  });
});

it("warns that quitting Ranked still counts", () => {
  render(
    <MatchMenuSheet
      open
      mode="ranked"
      clockRunning
      theme="matchday"
      isMuted={false}
      motionPref="system"
      onToggleTheme={() => {}}
      onToggleSound={() => {}}
      onSelectMotion={() => {}}
      onClose={() => {}}
      onQuitConfirmed={() => {}}
    />
  );
  fireEvent.click(screen.getByText("Quit match"));
  expect(screen.getByText(/still counts as one of your matches/)).toBeTruthy();
});

describe("Ranked texts and badges", () => {
  it("counts the way to the next division, also just below the own limit", () => {
    expect(getDivisionProgress("pro", 1320)).toEqual({ share: 0, next: { label: "World Class", pointsAway: 430 } });
    expect(getDivisionProgress("shooz_legend", 2200)).toEqual({ share: 1, next: null });
  });

  it("writes the time left", () => {
    expect(formatTimeLeft(76 * 3_600_000)).toBe("3d 4h");
    expect(formatTimeLeft(312 * 60_000)).toBe("5h 12m");
    expect(formatTimeLeft(-5)).toBe("1m");
  });

  it("has a complete 16x16 badge for every division", () => {
    for (const { id } of RANKED_DIVISIONS) {
      const { palette, rows } = DIVISION_BADGE_ART[id];
      expect(rows).toHaveLength(16);
      for (const row of rows) expect(row).toMatch(new RegExp(`^[.${Object.keys(palette).join("")}]{16}$`));
    }
  });
});
