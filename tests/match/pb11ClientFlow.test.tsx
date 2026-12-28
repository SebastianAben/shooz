import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useMatchFlow } from "@/components/match/useMatchFlow";
import { MATCH_CONFIG } from "@/contracts/game";
import type { MatchRepository, TriviaRepository } from "@/contracts/repositories";
import type {
  AnswerEvaluationResult,
  MatchState,
  MatchSummary,
  TriviaPromptPublic,
} from "@/contracts/trivia";
import { createInitialMatchState, matchReducer } from "@/engine/match/matchReducer";
import {
  ApiRequestError,
  createApiRepositories,
  type ServerMatchTiming,
} from "@/repositories/api";
import {
  createLocalMatchRepository,
  createLocalTriviaRepository,
} from "@/repositories/local";
import {
  createLocalServerStore,
  createServerTriviaService,
  loadCuratedDataset,
} from "@/server/trivia";

function makePrompt(index: number): TriviaPromptPublic {
  return {
    id: `pb11-prompt-${index}`,
    promptText: `PB11 Prompt #${index}`,
    category: "player",
    answerEntityType: "player",
    eraConstraint: null,
    packId: "core",
    packLabel: "Core",
    hintMetadataAvailable: false,
  };
}

function makeEval(promptId: string, promptIndex: number): AnswerEvaluationResult {
  return {
    promptId,
    promptIndex,
    isCorrect: true,
    normalizedInput: "messi",
    matchedCanonicalName: "Lionel Messi",
    outcome: "screamer",
    basePoints: 75,
    skinBonusPoints: 0,
    totalPoints: 75,
    communityPickPercentage: 2.5,
    animationId: "screamer_30_yard_thunderbastard",
    timedOut: false,
    evaluatedAtIso: new Date(1_700_000_000_000).toISOString(),
  };
}

function makeServerMatchState(
  mode: "daily" | "ranked",
  matchId: string,
  prompts: readonly TriviaPromptPublic[],
  totalPrompts = 7,
  results: readonly AnswerEvaluationResult[] = [],
  currentPromptIndex = 0
): MatchState {
  return {
    matchId,
    mode,
    theme: "matchday",
    phase: "preview",
    currentPromptIndex,
    totalPrompts,
    prompts,
    results,
    equippedSkinId: null,
    skinBonusActive: false,
    baseScore: results.reduce((s, r) => s + r.basePoints, 0),
    skinBonusScore: 0,
    totalScore: results.reduce((s, r) => s + r.basePoints, 0),
    dailyDateUtc: mode === "daily" ? "2026-12-29" : null,
    startedAtIso: "2026-12-29T10:00:00.000Z",
    promptStartedAtIso: "2026-12-29T10:00:00.000Z",
    completedAtIso: null,
  };
}

describe("PB11 Client: matchReducer one-at-a-time prompts", () => {
  it("uses server totalPrompts on START_MATCH and inserts nextPrompt on ADVANCE_PROMPT", () => {
    const p0 = makePrompt(0);
    const p1 = makePrompt(1);
    let state = createInitialMatchState({ mode: "ranked" });
    state = matchReducer(state, {
      type: "START_MATCH",
      matchId: "m-1",
      mode: "ranked",
      theme: "matchday",
      prompts: [p0],
      totalPrompts: 7,
      equippedSkin: null,
      nowMs: 1_000,
    });
    expect(state.totalPrompts).toBe(7);
    expect(state.prompts).toHaveLength(1);
    expect(state.prompts[0]).toEqual(p0);

    state = matchReducer(state, { type: "BEGIN_ANSWERING", nowMs: 4_000 });
    state = matchReducer(state, {
      type: "SUBMIT_ANSWER",
      evaluation: makeEval(p0.id, 0),
      nowMs: 5_000,
      serverAuthoritative: true,
    });

    // Advancing without nextPrompt when prompts[1] is missing must NOT leave screen without a question
    const refused = matchReducer(state, { type: "ADVANCE_PROMPT", nowMs: 8_000 });
    expect(refused.currentPromptIndex).toBe(0);
    expect(refused.phase).toBe("revealing");

    // Advancing WITH nextPrompt appends it and moves to index 1
    const advanced = matchReducer(state, {
      type: "ADVANCE_PROMPT",
      nowMs: 8_000,
      nextPrompt: p1,
    });
    expect(advanced.currentPromptIndex).toBe(1);
    expect(advanced.phase).toBe("preview");
    expect(advanced.prompts[1]).toEqual(p1);
    expect(advanced.totalPrompts).toBe(7);
  });
});

describe("PB11 Client: apiMatchRepository + apiTriviaRepository one-at-a-time", () => {
  it("grows prompts across advancePrompt and returns Ranked rareExamples at Full Time", async () => {
    const dataset = loadCuratedDataset();
    const clockMs = Date.parse("2026-12-29T10:00:00.000Z");
    const service = createServerTriviaService({
      dataset,
      store: createLocalServerStore({ persistFilePath: null }),
      now: () => clockMs,
    });

    // Simulate a Ranked server response sequence (1 prompt at a time)
    const prompts = dataset.prompts.slice(0, 7);
    let currentIdx = 0;
    const matchId = "fk-ranked-client-test";
    const results: AnswerEvaluationResult[] = [];

    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/matches" && method === "POST") {
        return Response.json(
          {
            matchId,
            mode: "ranked",
            theme: "matchday",
            equippedSkinId: null,
            skinBonusActive: false,
            prompts: [service.getPromptById(prompts[0]!.id)!],
            currentPromptIndex: 0,
            totalPrompts: 7,
            serverNowIso: new Date(clockMs).toISOString(),
            previewEndsAtIso: new Date(clockMs + 3000).toISOString(),
            answerDeadlineIso: new Date(clockMs + 28000).toISOString(),
            answerDurationMs: 25000,
            dailyDateUtc: null,
            dailyNumber: null,
            nextResetAtUtcIso: null,
            startedAtIso: new Date(clockMs).toISOString(),
          },
          { status: 201 }
        );
      }
      if (url === `/api/matches/${matchId}/answer` && method === "POST") {
        const body = JSON.parse(String(init?.body)) as { promptId: string };
        const ev = makeEval(body.promptId, currentIdx);
        results[currentIdx] = ev;
        return Response.json(ev, { status: 200 });
      }
      if (url === `/api/matches/${matchId}/advance` && method === "POST") {
        const body = JSON.parse(String(init?.body)) as { fromPromptIndex?: number };
        if (body.fromPromptIndex === currentIdx) {
          currentIdx += 1;
        }
        return Response.json(
          {
            matchId,
            currentPromptIndex: currentIdx,
            prompt: service.getPromptById(prompts[currentIdx]!.id)!,
            serverNowIso: new Date(clockMs).toISOString(),
            previewEndsAtIso: new Date(clockMs + 3000).toISOString(),
            answerDeadlineIso: new Date(clockMs + 28000).toISOString(),
            answerDurationMs: 25000,
          },
          { status: 200 }
        );
      }
      if (url === `/api/matches/${matchId}/complete` && method === "POST") {
        const rareExamples = await service.getPostMatchRareExamples(
          "ranked",
          prompts.map((p) => p.id)
        );
        const summary: MatchSummary = {
          matchId,
          mode: "ranked",
          totalPrompts: 7,
          correctCount: 7,
          baseScore: 525,
          skinBonusScore: 0,
          totalScore: 525,
          maxBaseScore: 700,
          skinBonusActive: false,
          equippedSkinId: null,
          shoozCoinsEarned: 72,
          gachaTicketsEarned: 0,
          results,
          dailyDateUtc: null,
          completedAtIso: new Date(clockMs).toISOString(),
        };
        return Response.json({ summary, rareExamples }, { status: 200 });
      }
      return Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 });
    }) as typeof fetch;

    const { matchRepo, triviaRepo } = createApiRepositories({ fetchImpl });
    const created = await matchRepo.createMatch({
      mode: "ranked",
      theme: "matchday",
      equippedSkinId: null,
    });
    expect(created.prompts).toHaveLength(1);
    expect(created.totalPrompts).toBe(7);

    const seenIds: string[] = [created.prompts[0]!.id];
    for (let i = 0; i < 7; i += 1) {
      const ev = await triviaRepo.evaluateAnswer({
        matchId,
        mode: "ranked",
        promptId: seenIds[i]!,
        promptIndex: i,
        rawInput: "Messi",
        submittedAtMs: clockMs,
        equippedSkinId: null,
      });
      await matchRepo.recordAnswerResult(matchId, ev);
      if (i < 6) {
        const adv = await matchRepo.advancePrompt(matchId, i);
        expect(adv.prompt?.id).toBe(prompts[i + 1]!.id);
        // Idempotent retry must not corrupt cached prompts
        const retry = await matchRepo.advancePrompt(matchId, i);
        expect(retry.prompt?.id).toBe(prompts[i + 1]!.id);
        seenIds.push(adv.prompt!.id);
      }
    }

    // Complete + rareExamples concurrently, exactly as useMatchFlow does
    const [summary, examples] = await Promise.all([
      matchRepo.completeMatch(matchId),
      triviaRepo.getPostMatchRareExamples("ranked", seenIds),
    ]);
    expect(summary.totalScore).toBe(525);
    expect(Object.keys(examples)).toHaveLength(7);
    for (const id of seenIds) {
      expect(examples[id]).toBeDefined();
      expect(await triviaRepo.getPromptById(id)).toMatchObject({ id });
    }
  });
});

describe("PB11 Client: useMatchFlow Ranked & one-at-a-time", () => {
  function setupFlow(overrides: {
    readonly mode?: "daily" | "casual" | "ranked";
    readonly matchRepo: MatchRepository & {
      advancePrompt?: (
        matchId: string,
        fromPromptIndex?: number
      ) => Promise<ServerMatchTiming & { readonly matchId: string; readonly prompt?: TriviaPromptPublic }>;
      getMatchTiming?: (matchId: string) => ServerMatchTiming | null;
    };
    readonly triviaRepo: TriviaRepository;
    readonly onRankedRefused?: (code: "RANKED_ACCOUNT_NEEDED" | "RANKED_LIMIT_REACHED" | "RANKED_IN_PROGRESS") => void;
    readonly onMatchCompleted?: (summary: MatchSummary, promptIds: readonly string[]) => void;
    readonly onToast?: (msg: string) => void;
  }) {
    const onToast = overrides.onToast ?? vi.fn();
    const onSelectMode = vi.fn();
    const stageDispatch = vi.fn();
    const hook = renderHook(() =>
      useMatchFlow({
        mode: overrides.mode ?? "ranked",
        theme: "matchday",
        equippedSkin: null,
        stageDispatch,
        onSelectMode,
        onToast,
        onRankedRefused: overrides.onRankedRefused,
        onMatchCompleted: overrides.onMatchCompleted,
        matchRepo: overrides.matchRepo,
        triviaRepo: overrides.triviaRepo,
      })
    );
    return { ...hook, onToast };
  }

  it("resumes Ranked on 409 RANKED_IN_PROGRESS", async () => {
    const p0 = makePrompt(0);
    const p1 = makePrompt(1);
    const resumeMatch = vi.fn(async (id: string) =>
      makeServerMatchState("ranked", id, [p0, p1], 7, [makeEval(p0.id, 0)], 1)
    );
    const matchRepo = {
      createMatch: vi.fn(async () => {
        throw new ApiRequestError(409, "RANKED_IN_PROGRESS", "Open Ranked match", {
          matchId: "fk-ranked-open",
        });
      }),
      getMatch: vi.fn(async () => null),
      resumeMatch,
      recordAnswerResult: vi.fn(async () =>
        makeServerMatchState("ranked", "fk-ranked-open", [p0, p1])
      ),
      completeMatch: vi.fn(async () => ({} as MatchSummary)),
      listRecentMatches: vi.fn(async () => []),
      advancePrompt: vi.fn(),
      getMatchTiming: vi.fn(() => null),
    };
    const triviaRepo = createLocalTriviaRepository();

    const { result } = setupFlow({ matchRepo, triviaRepo });
    await act(async () => {
      await result.current.startMatch("ranked");
    });

    expect(resumeMatch).toHaveBeenCalledWith("fk-ranked-open");
    expect(result.current.isInMatch).toBe(true);
    expect(result.current.engine.currentPromptIndex).toBe(1);
    expect(result.current.engine.totalPrompts).toBe(7);
    expect(result.current.currentPrompt?.id).toBe(p1.id);
    expect(result.current.rawInputs).toHaveLength(7);
  });

  it.each([
    "RANKED_LIMIT_REACHED",
    "RANKED_ACCOUNT_NEEDED",
  ] as const)("handles %s with START_FAILED and onRankedRefused", async (code) => {
    const onRankedRefused = vi.fn();
    const matchRepo = {
      createMatch: vi.fn(async () => {
        throw new ApiRequestError(
          code === "RANKED_ACCOUNT_NEEDED" ? 403 : 409,
          code,
          "Refused"
        );
      }),
      getMatch: vi.fn(async () => null),
      recordAnswerResult: vi.fn(),
      completeMatch: vi.fn(),
      listRecentMatches: vi.fn(async () => []),
      advancePrompt: vi.fn(),
      getMatchTiming: vi.fn(() => null),
    };
    const { result } = setupFlow({
      matchRepo,
      triviaRepo: createLocalTriviaRepository(),
      onRankedRefused,
    });

    await act(async () => {
      await result.current.startMatch("ranked");
    });

    expect(result.current.ui.beat).toBe("lobby");
    expect(result.current.ui.startError).toBeTruthy();
    expect(onRankedRefused).toHaveBeenCalledWith(code);
  });

  it("quitting Ranked with zero answers always sends forfeit and reports summary via onMatchCompleted", async () => {
    const p0 = makePrompt(0);
    const onMatchCompleted = vi.fn();
    const forfeitSummary: MatchSummary = {
      matchId: "fk-ranked-quit",
      mode: "ranked",
      totalPrompts: 7,
      correctCount: 0,
      baseScore: 0,
      skinBonusScore: 0,
      totalScore: 0,
      maxBaseScore: 700,
      skinBonusActive: false,
      equippedSkinId: null,
      shoozCoinsEarned: 0,
      forfeitedWithoutAnswers: true,
      gachaTicketsEarned: 0,
      results: [],
      dailyDateUtc: null,
      completedAtIso: "2026-12-29T10:01:00.000Z",
    };
    const completeMatch = vi.fn(async () => forfeitSummary);
    const matchRepo = {
      createMatch: vi.fn(async () =>
        makeServerMatchState("ranked", "fk-ranked-quit", [p0], 7)
      ),
      getMatch: vi.fn(async () => null),
      recordAnswerResult: vi.fn(),
      completeMatch,
      listRecentMatches: vi.fn(async () => []),
      advancePrompt: vi.fn(),
      getMatchTiming: vi.fn(() => null),
    };

    const { result } = setupFlow({
      matchRepo,
      triviaRepo: createLocalTriviaRepository(),
      onMatchCompleted,
    });

    await act(async () => {
      await result.current.startMatch("ranked");
    });
    expect(result.current.engine.results).toHaveLength(0);

    await act(async () => {
      result.current.quitToLobby();
      await Promise.resolve();
    });

    expect(completeMatch).toHaveBeenCalledWith("fk-ranked-quit", { forfeit: true });
    expect(onMatchCompleted).toHaveBeenCalledWith(forfeitSummary, [p0.id]);
  });

  it("resyncs Ranked by resuming on out-of-step PROMPT_MISMATCH and never leaves screen without a question on failed advance", async () => {
    vi.useFakeTimers();
    try {
      const p0 = makePrompt(0);
      const p1 = makePrompt(1);
      const resumeMatch = vi.fn(async (id: string) =>
        makeServerMatchState("ranked", id, [p0, p1], 7, [makeEval(p0.id, 0)], 1)
      );
      const advancePrompt = vi
        .fn()
        // First advance fails with network error -> screen must keep p0 visible!
        .mockRejectedValueOnce(new ApiRequestError(0, "NETWORK_ERROR", "offline"))
        // Second advance returns out-of-step -> must resync via resumeMatch!
        .mockRejectedValueOnce(
          new ApiRequestError(400, "PROMPT_MISMATCH", "out of step")
        );

      const triviaRepo: TriviaRepository = {
        ...createLocalTriviaRepository(),
        evaluateAnswer: vi.fn(async (sub) => makeEval(sub.promptId, sub.promptIndex)),
      };
      const matchRepo = {
        createMatch: vi.fn(async () =>
          makeServerMatchState("ranked", "fk-ranked-sync", [p0], 7)
        ),
        getMatch: vi.fn(async () => null),
        resumeMatch,
        recordAnswerResult: vi.fn(async () =>
          makeServerMatchState("ranked", "fk-ranked-sync", [p0], 7)
        ),
        completeMatch: vi.fn(),
        listRecentMatches: vi.fn(async () => []),
        advancePrompt,
        getMatchTiming: vi.fn(() => ({
          currentPromptIndex: 0,
          serverNowIso: new Date(Date.now()).toISOString(),
          previewEndsAtIso: new Date(Date.now() + MATCH_CONFIG.previewDurationMs).toISOString(),
          answerDeadlineIso: new Date(
            Date.now() + MATCH_CONFIG.previewDurationMs + MATCH_CONFIG.answerDurationMs
          ).toISOString(),
          answerDurationMs: MATCH_CONFIG.answerDurationMs,
        })),
      };

      const { result } = setupFlow({ matchRepo, triviaRepo });
      await act(async () => {
        await result.current.startMatch("ranked");
      });

      // Finish preview
      await act(async () => {
        vi.advanceTimersByTime(MATCH_CONFIG.previewDurationMs + 50);
      });
      expect(result.current.ui.beat).toBe("answering_typing");

      // Submit answer
      await act(async () => {
        result.current.submitRawAnswer("Messi");
        await Promise.resolve();
      });

      // Trigger stage impact + complete so we enter reveal_holding
      await act(async () => {
        result.current.handleStageAnimationEvent({
          type: "impact",
          animationId: "screamer_30_yard_thunderbastard",
        });
        result.current.handleStageAnimationEvent({
          type: "complete",
          animationId: "screamer_30_yard_thunderbastard",
        });
      });
      expect(result.current.ui.beat).toBe("reveal_holding");

      // Advance fails -> screen must STILL have currentPrompt p0
      await act(async () => {
        result.current.advancePrompt(false);
        await Promise.resolve();
      });
      expect(result.current.currentPrompt?.id).toBe(p0.id);
      expect(result.current.ui.beat).toBe("reveal_holding");

      // Advance returns PROMPT_MISMATCH -> resyncs via resumeMatch to p1
      await act(async () => {
        result.current.advancePrompt(false);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(resumeMatch).toHaveBeenCalledWith("fk-ranked-sync");
      expect(result.current.currentPrompt?.id).toBe(p1.id);
      expect(result.current.engine.currentPromptIndex).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the local repository without server working end-to-end", async () => {
    const triviaRepo = createLocalTriviaRepository();
    const matchRepo = createLocalMatchRepository(triviaRepo);
    const { result } = setupFlow({
      mode: "casual",
      matchRepo,
      triviaRepo,
    });
    await act(async () => {
      await result.current.startMatch("casual");
    });
    expect(result.current.isInMatch).toBe(true);
    expect(result.current.engine.prompts).toHaveLength(7);
    expect(result.current.engine.totalPrompts).toBe(7);
    expect(result.current.currentPrompt).not.toBeNull();
  });
});
