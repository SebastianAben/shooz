import { act, cleanup, render, renderHook, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RankedMatchResult, RankedStatus } from "@/contracts/ranked";
import type { AnswerEvaluationResult, MatchState, MatchSummary, TriviaPromptPublic } from "@/contracts/trivia";
import { FullTimeCard } from "@/components/match";
import { useMatchFlow } from "@/components/match/useMatchFlow";
import { ApiRequestError, noteServerClock, type ServerClock } from "@/repositories/api";
import { createLocalTriviaRepository } from "@/repositories/local";

/** What three reviews of PB11 found in the browser (29 December 2026). */

const PROMPTS: readonly TriviaPromptPublic[] = Array.from({ length: 7 }, (_, i) => ({
  id: `q${i}`, promptText: `Question ${i}`, category: "player", answerEntityType: "player",
  eraConstraint: null, packId: "core", packLabel: "Core", hintMetadataAvailable: false,
}));
const RESULTS: readonly AnswerEvaluationResult[] = PROMPTS.map((prompt, promptIndex) => ({
  promptId: prompt.id, promptIndex, isCorrect: true, normalizedInput: "messi", matchedCanonicalName: "Lionel Messi",
  outcome: "outside_box", basePoints: 50, skinBonusPoints: 0, totalPoints: 50, communityPickPercentage: 2,
  animationId: "outside_box_top_bins_curler", timedOut: false, evaluatedAtIso: "2026-12-29T10:00:00.000Z",
}));
const RANKED: RankedMatchResult = {
  weekId: "2026-W53", ratingBefore: 0, ratingAfter: 219, divisionBefore: "sunday_league", divisionAfter: "sunday_league",
  weeklyScoreBefore: 0, weeklyScoreAfter: 350, matchesLeft: 0,
};
const SUMMARY: MatchSummary = {
  matchId: "m1", mode: "ranked", totalPrompts: 7, correctCount: 7, baseScore: 350, skinBonusScore: 0, totalScore: 350,
  maxBaseScore: 700, skinBonusActive: false, equippedSkinId: null, shoozCoinsEarned: 55, gachaTicketsEarned: 0,
  results: RESULTS, dailyDateUtc: null, completedAtIso: "2026-12-29T10:05:00.000Z", ranked: RANKED,
};
const match = (played: number): MatchState => ({
  matchId: "m1", mode: "ranked", theme: "matchday", phase: "preview", currentPromptIndex: Math.min(played, 6), totalPrompts: 7,
  prompts: PROMPTS.slice(0, Math.min(played, 6) + 1), results: RESULTS.slice(0, played), equippedSkinId: null, skinBonusActive: false,
  baseScore: 0, skinBonusScore: 0, totalScore: 0, dailyDateUtc: null, startedAtIso: "2026-12-29T10:00:00.000Z",
  promptStartedAtIso: "2026-12-29T10:00:00.000Z", completedAtIso: null,
});

function setup(played: number, completeMatch: () => Promise<MatchSummary>) {
  const calls = { onToast: vi.fn(), onRankedChanged: vi.fn(), onMatchCompleted: vi.fn() };
  const matchRepo = {
    createMatch: vi.fn(async () => match(0)),
    resumeMatch: vi.fn(async () => match(played)),
    getMatch: vi.fn(async () => null),
    recordAnswerResult: vi.fn(),
    completeMatch: vi.fn(completeMatch),
    listRecentMatches: vi.fn(async () => []),
    advancePrompt: vi.fn(),
    getMatchTiming: vi.fn(() => null),
  };
  const triviaRepo = createLocalTriviaRepository();
  const stageDispatch = vi.fn();
  const onSelectMode = vi.fn();
  const hook = renderHook(() =>
    useMatchFlow({ mode: "ranked", theme: "matchday", equippedSkin: null, stageDispatch, onSelectMode, matchRepo, triviaRepo, ...calls })
  );
  return { ...hook, ...calls, matchRepo };
}
const offline = () => new ApiRequestError(0, "REQUEST_TIMEOUT", "offline");

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("Resume Ranked", () => {
  it("never starts a new match, also when the old one ended on another device", async () => {
    const { result, matchRepo, onRankedChanged, onToast } = setup(2, async () => SUMMARY);
    matchRepo.resumeMatch.mockRejectedValueOnce(new ApiRequestError(409, "MATCH_COMPLETED", "over"));
    await act(() => result.current.resumeRanked("m1"));
    expect(matchRepo.createMatch).not.toHaveBeenCalled();
    expect(result.current.ui.beat).toBe("lobby");
    expect(onRankedChanged).toHaveBeenCalledOnce();
    expect(onToast).toHaveBeenCalledWith("That Ranked match has already ended.");
    await act(() => result.current.resumeRanked("m1"));
    expect(result.current.isInMatch).toBe(true);
    expect(result.current.engine.currentPromptIndex).toBe(2);
  });

  it("shows Full Time when only the last request was missing", async () => {
    const { result, onMatchCompleted } = setup(7, async () => SUMMARY);
    await act(() => result.current.resumeRanked("m1"));
    expect(result.current.ui.beat).toBe("summary");
    expect(result.current.engine.summary).toEqual(SUMMARY);
    expect(result.current.engine.prompts).toHaveLength(7);
    expect(result.current.rawInputs[0]).toBe("Lionel Messi");
    expect(onMatchCompleted).toHaveBeenCalledWith(SUMMARY, PROMPTS.map((p) => p.id));
  });
});

describe("Quitting without a connection", () => {
  it("says so and ends the match when the connection is back", async () => {
    let online = false;
    const { result, matchRepo, onToast, onRankedChanged, onMatchCompleted } = setup(1, async () => {
      if (!online) throw offline();
      return SUMMARY;
    });
    await act(() => result.current.startMatch("ranked"));
    await act(async () => result.current.quitToLobby());
    expect(onToast).toHaveBeenLastCalledWith(expect.stringMatching(/No connection/));
    expect(onRankedChanged).toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(2_500));
    online = true;
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(matchRepo.completeMatch).toHaveBeenLastCalledWith("m1", { forfeit: true });
    expect(onMatchCompleted).toHaveBeenCalledOnce();
    const calls = matchRepo.completeMatch.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(300_000));
    expect(matchRepo.completeMatch).toHaveBeenCalledTimes(calls);
  });

  it("does not end the match any more once the player is back in it", async () => {
    const { result, matchRepo } = setup(1, async () => {
      throw offline();
    });
    await act(() => result.current.startMatch("ranked"));
    await act(async () => result.current.quitToLobby());
    await act(() => result.current.resumeRanked("m1"));
    const calls = matchRepo.completeMatch.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(2_900));
    expect(result.current.isInMatch).toBe(true);
    expect(matchRepo.completeMatch).toHaveBeenCalledTimes(calls);
  });
});

describe("Full Time of a Ranked match", () => {
  const STATUS: RankedStatus = {
    open: true, weekId: "2026-W53", weekEndsAtIso: "2027-01-04T00:00:00.000Z", rating: 219, division: "sunday_league",
    bestDivision: "sunday_league", matchesUsed: 15, matchesLeft: 0, weeklyScore: 350, countedScores: [350], openMatchId: null,
  };
  function card(summary: MatchSummary, rankedStatus: RankedStatus | null = STATUS) {
    const calls = { onPlayAgain: vi.fn(), onPlayCasual: vi.fn(), onOpenLeaderboard: vi.fn() };
    render(
      <FullTimeCard
        summary={summary} prompts={PROMPTS} rawInputs={[]} reducedMotion rankedStatus={rankedStatus}
        place={{ board: "weekly", rank: 12, totalPlayers: 1340 }}
        onShare={() => {}} onSwitchMode={() => {}} onReport={() => {}} headingRef={createRef()} {...calls}
      />
    );
    const button = screen.getByTestId("play-again-button") as HTMLButtonElement;
    return { ...calls, button };
  }

  it("shows the rating and the place, and offers Casual when no match is left", () => {
    const { button, onPlayCasual, onOpenLeaderboard } = card(SUMMARY);
    expect(screen.getByTestId("ranked-result-left").textContent).toBe("0");
    button.click();
    expect(onPlayCasual).toHaveBeenCalledOnce();
    expect(screen.getByTestId("full-time-place").textContent).toContain("12 of 1,340");
    screen.getByTestId("full-time-place").click();
    expect(onOpenLeaderboard).toHaveBeenCalledOnce();
  });

  it("speaks of last week after Monday 00:00 UTC and offers the next match", () => {
    const { button, onPlayAgain } = card(SUMMARY, { ...STATUS, weekId: "2027-W01", matchesUsed: 0, matchesLeft: 15 });
    expect(screen.getByTestId("ranked-result").textContent).toContain("last week");
    expect(screen.queryByTestId("ranked-result-left")).toBeNull();
    button.click();
    expect(onPlayAgain).toHaveBeenCalledOnce();
  });

  it("promises no coins and no next match before the server has the result", () => {
    const { ranked: _ranked, ...rest } = SUMMARY;
    void _ranked;
    const { button } = card({ ...rest, provisional: true }, { ...STATUS, matchesUsed: 14, matchesLeft: 1 });
    expect(screen.getByTestId("ranked-waiting")).toBeTruthy();
    expect(button.disabled).toBe(true);
    expect(screen.getByText(/Shooz Coins/).closest(".hidden")).not.toBeNull();
  });
});

describe("the server's clock", () => {
  it("is not moved by one slow answer", () => {
    const clock: ServerClock = { current: null };
    const server = Date.parse("2026-12-29T10:00:00.000Z");
    // True offset: `server`. A fast answer first, then one that took four seconds to arrive.
    expect(noteServerClock(clock, new Date(server + 1_010).toISOString(), 1_000, 1_040)).toBeCloseTo(server - 10, -2);
    const offset = noteServerClock(clock, new Date(server + 5_020).toISOString(), 5_000, 9_000)!;
    expect(Math.abs(offset - server)).toBeLessThanOrEqual(30);
  });

  it("starts again when the device slept", () => {
    const clock: ServerClock = { current: null };
    noteServerClock(clock, new Date(1_000_020).toISOString(), 0, 40);
    expect(noteServerClock(clock, new Date(4_600_120).toISOString(), 100, 140)).toBe(4_600_000);
  });
});
