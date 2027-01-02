import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { createRef, useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FullTimeCard,
  KickOffPlate,
  MatchHud,
  MatchMenuSheet,
  PlayLobby,
  useMatchFlow,
  type FullTimeCardProps,
  type PlayLobbyProps,
} from "@/components/match";
import { ShoozShell } from "@/components/shell/ShoozShell";
import { Sheet } from "@/components/ui/Sheet";
import { QUESTION_TOPICS, type GameMode, type QuestionTopic } from "@/contracts/game";
import type { RankedStatus } from "@/contracts/ranked";
import type { CreateMatchInput, DailyEntry, MatchRepository, TriviaRepository } from "@/contracts/repositories";
import type { MatchState, MatchSummary } from "@/contracts/trivia";
import {
  SYNTHETIC_FIXTURE_PROMPTS,
  createLocalDailyProgressRepository,
  createLocalUserPreferencesRepository,
} from "@/repositories/local";
import { createMemoryWallet } from "../helpers/memoryWallet";

vi.mock("@/components/stage/PixelStadiumStage", () => ({ PixelStadiumStage: () => null }));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

const LABELS: Readonly<Record<QuestionTopic, string>> = {
  general: "General",
  club: "Clubs",
  national_team: "National Teams",
  player: "Players",
  manager: "Managers",
};

function makeSummary(mode: GameMode, topic?: QuestionTopic, matchId = `m-${mode}`): MatchSummary {
  return {
    matchId, mode, totalPrompts: 7, correctCount: 0, baseScore: 0, skinBonusScore: 0, totalScore: 0, maxBaseScore: 700,
    skinBonusActive: mode === "casual", equippedSkinId: null, shoozCoinsEarned: 0, gachaTicketsEarned: 0, results: [],
    dailyDateUtc: mode === "daily" ? "2027-01-02" : null, completedAtIso: "2027-01-02T12:00:00.000Z",
    ...(topic ? { topic } : {}),
  };
}

function makeMatch(input: Pick<CreateMatchInput, "mode" | "topic">, matchId: string): MatchState {
  return {
    matchId, mode: input.mode, theme: "matchday", phase: "preview", currentPromptIndex: 0, totalPrompts: 7,
    prompts: SYNTHETIC_FIXTURE_PROMPTS, results: [], equippedSkinId: null, skinBonusActive: input.mode === "casual",
    baseScore: 0, skinBonusScore: 0, totalScore: 0, dailyDateUtc: input.mode === "daily" ? "2027-01-02" : null,
    startedAtIso: "2027-01-02T12:00:00.000Z", promptStartedAtIso: "2027-01-02T12:00:00.000Z", completedAtIso: null,
    ...(input.topic ? { topic: input.topic } : {}),
  };
}

function makeMatchRepo() {
  let count = 0;
  const createMatch = vi.fn<MatchRepository["createMatch"]>(async (input) => makeMatch(input, `m-${++count}`));
  return {
    createMatch,
    getMatch: vi.fn(), recordAnswerResult: vi.fn(), completeMatch: vi.fn(async () => makeSummary("casual")),
    listRecentMatches: vi.fn(async () => []),
  } satisfies MatchRepository;
}

function makeTriviaRepo() {
  return {
    getDailyPack: vi.fn(), getRandomPack: vi.fn(), getPromptById: vi.fn(), evaluateAnswer: vi.fn(), requestHint: vi.fn(),
    reportMissingAnswer: vi.fn(), getPostMatchRareExamples: vi.fn(async () => ({})),
  } satisfies TriviaRepository;
}

const FINISHED_DAILY: DailyEntry = {
  dateUtc: "2027-01-02", matchId: "d", dailyNumber: 33, totalScore: 0, baseScore: 0, mode: "daily",
  outcomes: ["miss", "miss", "miss", "miss", "miss", "miss", "miss"], completedAtIso: "2027-01-02T10:00:00.000Z",
};

const RANKED_USED_UP: RankedStatus = {
  open: true, weekId: "2026-W53", weekEndsAtIso: "2027-01-04T00:00:00.000Z", rating: 938, division: "amateur", bestDivision: "amateur",
  matchesUsed: 15, matchesLeft: 0, weeklyScore: 0, countedScores: [], openMatchId: null, news: null,
};

const row = (topic: QuestionTopic) => screen.getByTestId(`topic-option-${topic}`);
const press = (key: string, init: object = {}) => fireEvent.keyDown(document.activeElement!, { key, ...init });

function renderLobby(mode: GameMode, props: Partial<PlayLobbyProps> = {}) {
  const onSelectTopic = vi.fn(), onKickOff = vi.fn();
  function Lobby() {
    const [topic, setTopic] = useState<QuestionTopic>(props.selectedTopic ?? "general");
    return (
      <PlayLobby
        selectedMode={mode} onSelectMode={vi.fn()} equippedSkin={null} dailyResetAtIso="2027-01-03T00:00:00.000Z"
        isStarting={false} onKickOff={onKickOff} isPracticeBuild={false} {...props}
        selectedTopic={topic}
        onSelectTopic={(next) => { onSelectTopic(next); setTopic(next); }}
      />
    );
  }
  render(<Lobby />);
  return { onSelectTopic, onKickOff };
}

describe("lobby: the Topic button", () => {
  it("stands next to Play Casual and names the topic", () => {
    renderLobby("casual", { selectedTopic: "national_team" });
    const trigger = screen.getByRole("button", { name: "Topic: National Teams" });
    expect(trigger.getAttribute("data-testid")).toBe("lobby-topic-button");
    expect(trigger.getAttribute("aria-haspopup")).toBe("dialog");
    expect(screen.getByTestId("kick-off-button").textContent).toBe("Play Casual");
    expect(trigger.parentElement).toBe(screen.getByTestId("kick-off-button").parentElement);
  });

  it.each<[string, GameMode, Partial<PlayLobbyProps>]>([
    ["Daily", "daily", {}],
    ["a finished Daily that offers Casual", "daily", { dailyCompletedEntry: FINISHED_DAILY }],
    ["Ranked", "ranked", {}],
    ["Ranked with no match left, which offers Casual", "ranked", { rankedStatus: RANKED_USED_UP }],
  ])("is not there for %s", (_name, mode, props) => {
    renderLobby(mode, props);
    expect(screen.getByTestId("kick-off-button")).toBeTruthy();
    expect(screen.queryByTestId("lobby-topic-button")).toBeNull();
  });

  it("is locked while the match loads", () => {
    renderLobby("casual", { isStarting: true });
    expect(screen.getByTestId<HTMLButtonElement>("lobby-topic-button").disabled).toBe(true);
  });
});

describe("the topic sheet", () => {
  const open = (selectedTopic: QuestionTopic = "general") => {
    const calls = renderLobby("casual", { selectedTopic });
    const trigger = screen.getByTestId("lobby-topic-button");
    fireEvent.click(trigger);
    return { ...calls, trigger };
  };

  it("lists the five topics, with the focus on the chosen one", () => {
    open("player");
    expect(screen.getByRole("dialog", { name: "Choose a topic" })).toBeTruthy();
    expect(screen.getByText("Casual only. Daily and Ranked stay mixed.")).toBeTruthy();
    expect(screen.getByRole("radiogroup", { name: "Casual question topic" })).toBeTruthy();
    for (const topic of QUESTION_TOPICS) {
      expect(row(topic).textContent).toContain(LABELS[topic]);
      expect(row(topic).getAttribute("aria-checked")).toBe(String(topic === "player"));
    }
    expect(document.activeElement).toBe(row("player"));
  });

  it("is outside the lobby panel, which would clip it", () => {
    const { trigger } = open();
    expect(trigger.closest("div.flex-col")!.contains(screen.getByRole("dialog"))).toBe(false);
  });

  it("arrows move the choice round without closing or saving", () => {
    const { onSelectTopic } = open("player");
    press("ArrowDown");
    expect(document.activeElement).toBe(row("manager"));
    press("ArrowRight");
    expect(document.activeElement).toBe(row("general"));
    press("ArrowUp");
    press("ArrowLeft");
    expect(document.activeElement).toBe(row("player"));
    press("ArrowLeft");
    expect(row("national_team").getAttribute("aria-checked")).toBe("true");
    expect(row("player").getAttribute("aria-checked")).toBe("false");
    expect(onSelectTopic).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it.each(["Enter", " "])("key %j confirms, closes and gives the focus back, without starting a match", (key) => {
    const { onSelectTopic, onKickOff, trigger } = open();
    press("ArrowDown");
    press(key);
    expect(onSelectTopic.mock.calls).toEqual([["club"]]);
    expect(onKickOff).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute("aria-label")).toBe("Topic: Clubs");
  });

  it("a click on a row confirms it", () => {
    const { onSelectTopic, trigger } = open();
    fireEvent.click(row("manager"));
    expect(onSelectTopic.mock.calls).toEqual([["manager"]]);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("the Enter that opened the sheet, still held down, neither confirms nor reopens it", () => {
    const { onSelectTopic, trigger } = open();
    press("Enter", { repeat: true });
    expect(onSelectTopic).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeTruthy();
    press("Enter");
    // false: the browser was told not to click the button again.
    expect(fireEvent.keyDown(trigger, { key: "Enter", repeat: true })).toBe(false);
  });

  it.each(["Escape", "Close", "backdrop"])("%s cancels, and the next opening starts at the saved topic", (way) => {
    const { onSelectTopic, trigger } = open("club");
    press("ArrowDown");
    if (way === "Escape") press("Escape");
    else if (way === "Close") fireEvent.click(screen.getByRole("button", { name: "Close" }));
    else fireEvent.click(screen.getByRole("dialog").previousElementSibling!);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(onSelectTopic).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);
    fireEvent.click(trigger);
    expect(document.activeElement).toBe(row("club"));
  });

  it("Tab stays inside, and stops only at the chosen row", () => {
    open("club");
    expect(press("Tab")).toBe(false);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Close" }));
    expect(press("Tab", { shiftKey: true })).toBe(false);
    expect(document.activeElement).toBe(row("club"));
  });
});

describe("Sheet focus on opening", () => {
  function Probe({ useInitial }: { readonly useInitial: boolean }) {
    const ref = useRef<HTMLButtonElement | null>(null);
    return (
      <Sheet open title="Probe" onClose={vi.fn()} initialFocusRef={useInitial ? ref : undefined}>
        <button type="button">First</button>
        <button ref={ref} type="button">Second</button>
      </Sheet>
    );
  }

  it("goes to initialFocusRef, and to the first control without it", () => {
    render(<Probe useInitial />);
    expect(document.activeElement).toBe(screen.getByText("Second"));
    cleanup();
    render(<Probe useInitial={false} />);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Close" }));
  });
});

describe("Full Time", () => {
  const renderCard = (summary: MatchSummary, props: Partial<FullTimeCardProps> = {}) =>
    render(
      <FullTimeCard
        summary={summary} prompts={[]} rawInputs={[]} reducedMotion onShare={vi.fn()} onPlayAgain={vi.fn()}
        onSwitchMode={vi.fn()} onReport={vi.fn()} headingRef={createRef()} {...props}
      />
    );

  it("names a focused topic on the chip, and only that", () => {
    const chip = () => screen.getByTestId("full-time-mode-chip").textContent;
    renderCard(makeSummary("casual", "national_team"));
    expect(chip()).toBe("CASUAL · NATIONAL TEAMS");
    cleanup();
    renderCard(makeSummary("casual", "general"));
    expect(chip()).toBe("CASUAL");
    cleanup();
    renderCard(makeSummary("casual"));
    expect(chip()).toBe("CASUAL");
  });

  it("lets the player change the topic before Play again", () => {
    const onSelectTopic = vi.fn(), onPlayAgain = vi.fn();
    renderCard(makeSummary("casual", "club"), { selectedTopic: "club", onSelectTopic, onPlayAgain });
    const trigger = screen.getByTestId("fulltime-topic-button");
    expect(trigger.getAttribute("aria-label")).toBe("Topic: Clubs");
    expect(trigger.parentElement).toBe(screen.getByTestId("play-again-button").parentElement);
    fireEvent.click(trigger);
    fireEvent.click(row("player"));
    expect(onSelectTopic.mock.calls).toEqual([["player"]]);
    expect(onPlayAgain).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);
  });

  it.each(["daily", "ranked"] as const)("has no Topic button after %s", (mode) => {
    renderCard(makeSummary(mode), { onSelectTopic: vi.fn() });
    expect(screen.getByTestId("play-again-button")).toBeTruthy();
    expect(screen.queryByTestId("fulltime-topic-button")).toBeNull();
  });
});

describe("during the match", () => {
  it("the kick-off plate has a second line for a focused topic", () => {
    const { rerender } = render(<KickOffPlate visible topicLabel="National Teams" />);
    expect(screen.getByTestId("kickoff-topic").textContent).toBe("NATIONAL TEAMS");
    rerender(<KickOffPlate visible />);
    expect(screen.getByTestId("kickoff-plate").textContent).toBe("KICK OFF!");
  });

  it("the HUD chip names the topic only on a wide screen", () => {
    const hud = (mode: GameMode, topic?: QuestionTopic) => (
      <MatchHud
        mode={mode} topic={topic} promptIndex={0} totalPrompts={7} shots={[]} baseScore={0} skinBonusScore={0} skinBonusActive={false}
        compact={false} shoozCoins={0} onOpenMenu={vi.fn()} theme="matchday" soundState="on" motionPref="system"
        effectiveReducedMotion={false} onToggleTheme={vi.fn()} onCycleSound={vi.fn()} onCycleMotion={vi.fn()}
      />
    );
    const { rerender } = render(hud("casual", "club"));
    expect(screen.getByTestId("hud-mode").textContent).toBe("CASUAL · CLUBS");
    expect(screen.getByTestId("hud-topic").className.split(" ")).toEqual(
      expect.arrayContaining(["hidden", "min-[1280px]:inline"])
    );
    rerender(hud("casual", "general"));
    expect(screen.getByTestId("hud-mode").textContent).toBe("CASUAL");
    rerender(hud("ranked", "club"));
    expect(screen.getByTestId("hud-mode").textContent).toBe("RANKED");
  });

  it("the match menu says the topic of a Casual match", () => {
    const menu = (mode: GameMode, topic?: QuestionTopic) => (
      <MatchMenuSheet
        open mode={mode} topic={topic} clockRunning theme="matchday" isMuted={false} motionPref="system" onToggleTheme={vi.fn()}
        onToggleSound={vi.fn()} onSelectMotion={vi.fn()} onClose={vi.fn()} onQuitConfirmed={vi.fn()}
      />
    );
    const { rerender } = render(menu("casual", "manager"));
    expect(screen.getByTestId("menu-topic-row").textContent).toBe("TopicManagers");
    expect(screen.getByTestId("menu-topic-row").querySelector("button")).toBeNull();
    rerender(menu("casual"));
    expect(screen.getByTestId("menu-topic-row").textContent).toBe("TopicGeneral");
    rerender(menu("daily"));
    expect(screen.queryByTestId("menu-topic-row")).toBeNull();
  });
});

describe("match flow", () => {
  function setup(mode: GameMode, casualTopic?: QuestionTopic) {
    const matchRepo = makeMatchRepo(), onSelectTopic = vi.fn();
    const { result } = renderHook(() =>
      useMatchFlow({
        mode, casualTopic, onSelectTopic, theme: "matchday", equippedSkin: null, stageDispatch: vi.fn(), onSelectMode: vi.fn(),
        onToast: vi.fn(), matchRepo, triviaRepo: makeTriviaRepo(),
      })
    );
    return { flow: () => result.current, matchRepo, onSelectTopic };
  }

  it("sends the topic for Casual and never for Daily or Ranked", async () => {
    for (const mode of ["casual", "daily", "ranked"] as const) {
      const { flow, matchRepo } = setup(mode, "club");
      await act(() => flow().startMatch());
      expect(matchRepo.createMatch.mock.calls[0]![0].topic).toBe(mode === "casual" ? "club" : undefined);
    }
  });

  it("shows the topic the server chose, not the one that was asked for", async () => {
    const { flow, matchRepo } = setup("casual", "club");
    matchRepo.createMatch.mockResolvedValueOnce(makeMatch({ mode: "casual", topic: "manager" }, "m"));
    await act(() => flow().startMatch());
    expect(flow().engine.topic).toBe("manager");
  });

  it("says the topic at kick-off", async () => {
    vi.useFakeTimers();
    const { flow } = setup("casual", "national_team");
    await act(() => flow().startMatch());
    await act(async () => { await vi.advanceTimersByTimeAsync(3100); });
    expect(flow().announcement).toMatch(/^Kick off\. National Teams\. \d+ seconds\.$/);
  });

  /** Runs the clock out on all seven questions. */
  async function playToFullTime(flow: () => ReturnType<typeof useMatchFlow>) {
    for (let i = 0; i < 400 && flow().ui.beat !== "summary"; i += 1) {
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    }
    expect(flow().ui.beat).toBe("summary");
  }

  it("Play again repeats the topic just played, or the one picked at Full Time for that match only", async () => {
    vi.useFakeTimers();
    const { flow, matchRepo, onSelectTopic } = setup("casual", "club");
    matchRepo.completeMatch.mockImplementation(async () => makeSummary("casual", flow().engine.topic, flow().engine.matchId!));
    matchRepo.recordAnswerResult.mockImplementation(async () => makeMatch({ mode: "casual" }, flow().engine.matchId!));
    const topics = () => matchRepo.createMatch.mock.calls.map(([input]) => input.topic);

    // Started as General while the saved topic is Clubs, as from a finished Daily.
    await act(() => flow().startMatch("casual", "general"));
    await playToFullTime(flow);
    expect(flow().replayTopic).toBe("general");
    await act(async () => { flow().playAgainFromSummary(); });
    expect(topics()).toEqual(["general", "general"]);
    expect(onSelectTopic).not.toHaveBeenCalled();

    await playToFullTime(flow);
    act(() => flow().selectReplayTopic("player"));
    expect(onSelectTopic.mock.calls).toEqual([["player"]]);
    expect(flow().replayTopic).toBe("player");
    expect(flow().engine.summary?.topic).toBe("general");
    await act(async () => { flow().playAgainFromSummary(); });
    expect(topics()).toEqual(["general", "general", "player"]);
    expect(flow().engine.topic).toBe("player");
  });
});

describe("the whole game", () => {
  async function renderShell(saved: { lastMode: GameMode; lastCasualTopic?: QuestionTopic }, dailyDone = false) {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "offline" }, { status: 503 })));
    const prefsRepo = createLocalUserPreferencesRepository();
    const dailyProgressRepo = createLocalDailyProgressRepository();
    await prefsRepo.savePreferences(saved);
    if (dailyDone) await dailyProgressRepo.recordCompletion(FINISHED_DAILY);
    const matchRepo = makeMatchRepo();
    const mount = () => render(
      <ShoozShell
        initialTheme="matchday" initialMotionPreference="reduce" prefsRepo={prefsRepo} dailyProgressRepo={dailyProgressRepo}
        walletRepo={createMemoryWallet().repo} matchRepo={matchRepo} triviaRepo={makeTriviaRepo()}
        nowFn={() => Date.parse("2027-01-02T12:00:00.000Z")}
      />
    );
    mount();
    return { prefsRepo, matchRepo, mount };
  }
  const trigger = () => screen.getByTestId("lobby-topic-button");

  it("keeps the topic over a mode switch and a reload, and starts the match with it", async () => {
    const { prefsRepo, matchRepo, mount } = await renderShell({ lastMode: "casual" });
    fireEvent.click(trigger());
    // In the shell, where the tap sound is listened for, but not in the panel.
    const dialog = screen.getByRole("dialog");
    expect(dialog.closest("[data-shell-mode]")).toBeTruthy();
    expect(dialog.closest(".floating-panel")).toBeNull();
    fireEvent.click(row("manager"));
    await waitFor(async () => expect((await prefsRepo.getPreferences()).lastCasualTopic).toBe("manager"));
    expect(matchRepo.createMatch).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("mode-card-daily"));
    expect(screen.queryByTestId("lobby-topic-button")).toBeNull();
    fireEvent.click(screen.getByTestId("mode-card-casual"));
    expect(trigger().getAttribute("aria-label")).toBe("Topic: Managers");

    cleanup();
    mount();
    await waitFor(() => expect(trigger().getAttribute("aria-label")).toBe("Topic: Managers"));
    fireEvent.click(screen.getByTestId("kick-off-button"));
    await waitFor(() => expect(screen.getByTestId("hud-mode").textContent).toBe("CASUAL · MANAGERS"));
    expect(matchRepo.createMatch.mock.calls[0]![0]).toMatchObject({ mode: "casual", topic: "manager" });
  });

  it("Casual from a finished Daily is General and leaves the saved topic alone", async () => {
    const { prefsRepo, matchRepo } = await renderShell({ lastMode: "daily", lastCasualTopic: "club" }, true);
    await waitFor(() => expect(screen.getByTestId("lobby-share-daily-button")).toBeTruthy());
    fireEvent.click(screen.getByTestId("kick-off-button"));
    await waitFor(() => expect(matchRepo.createMatch).toHaveBeenCalled());
    expect(matchRepo.createMatch.mock.calls[0]![0]).toMatchObject({ mode: "casual", topic: "general" });
    await waitFor(() => expect(screen.getByTestId("hud-mode").textContent).toBe("CASUAL"));
    expect((await prefsRepo.getPreferences()).lastCasualTopic).toBe("club");
  });
});
