import type { GameMode, QuestionTopic, ThemeId } from "@/contracts/game";
import type {
  CompleteMatchOptions,
  CreateMatchInput,
  MatchRepository,
} from "@/contracts/repositories";
import type {
  AnswerEvaluationResult,
  MatchState,
  MatchSummary,
  TriviaPromptPublic,
} from "@/contracts/trivia";
import { getDeviceId, rotateDeviceId } from "@/repositories/local/deviceId";
import {
  ApiRequestError,
  apiRequest,
  forgetOldMatches,
  getDefaultApiSessionBridge,
  getMatchClientHeaders,
  makeEvaluatedPromptKey,
  makePromptListKey,
  noteServerClock,
  withGuestMovedRetry,
  type ApiClientOptions,
  type ApiMatchSessionBridge,
  type CompletedMatchBundle,
  type ServerClock,
  type ServerMatchTiming,
} from "./apiClient";

export interface ApiMatchRepositoryOptions extends ApiClientOptions {
  readonly bridge?: ApiMatchSessionBridge;
}

interface CreateMatchApiResponse {
  readonly matchId: string;
  readonly mode: GameMode;
  readonly theme: ThemeId;
  readonly topic?: QuestionTopic;
  readonly equippedSkinId: string | null;
  readonly skinBonusActive: boolean;
  readonly prompts: readonly TriviaPromptPublic[];
  readonly currentPromptIndex: number;
  readonly totalPrompts: number;
  readonly serverNowIso?: string;
  readonly previewEndsAtIso: string;
  readonly answerDeadlineIso: string;
  readonly answerDurationMs: number;
  readonly dailyDateUtc: string | null;
  readonly dailyNumber: number | null;
  readonly nextResetAtUtcIso: string | null;
  readonly startedAtIso: string;
  readonly resumes?: number;
}

interface ResumeMatchApiResponse extends CreateMatchApiResponse {
  readonly results: readonly AnswerEvaluationResult[];
}

export interface AdvanceMatchPromptResponse extends ServerMatchTiming {
  readonly matchId: string;
  readonly prompt?: TriviaPromptPublic;
}

export interface ApiMatchRepository extends MatchRepository {
  advancePrompt(
    matchId: string,
    fromPromptIndex?: number
  ): Promise<AdvanceMatchPromptResponse>;
  getMatchTiming(matchId: string): ServerMatchTiming | null;
}

export function createApiMatchRepository(
  options: ApiMatchRepositoryOptions = {}
): ApiMatchRepository {
  const bridge = options.bridge ?? getDefaultApiSessionBridge();
  const serverClock: ServerClock = { current: null };
  const completionRequests = new Map<string, string>();

  function updatePromptIndex(
    matchId: string,
    prompts: readonly TriviaPromptPublic[]
  ): void {
    for (const prompt of prompts) {
      bridge.promptsById.set(prompt.id, prompt);
    }
    for (const [key, mappedId] of bridge.matchIdByPromptKey.entries()) {
      if (mappedId === matchId) {
        bridge.matchIdByPromptKey.delete(key);
      }
    }
    if (prompts.length > 0) {
      bridge.matchIdByPromptKey.set(
        makePromptListKey(prompts.map((p) => p.id)),
        matchId
      );
    }
  }

  function rememberMatch(
    started: CreateMatchApiResponse,
    results: readonly AnswerEvaluationResult[],
    serverOffsetMs: number | undefined
  ): MatchState {
    updatePromptIndex(started.matchId, started.prompts);
    bridge.timingsByMatchId.set(started.matchId, {
      currentPromptIndex: started.currentPromptIndex,
      serverNowIso: started.serverNowIso,
      serverOffsetMs,
      previewEndsAtIso: started.previewEndsAtIso,
      answerDeadlineIso: started.answerDeadlineIso,
      answerDurationMs: started.answerDurationMs,
    });

    const baseScore = results.reduce((sum, r) => sum + r.basePoints, 0);
    const skinBonusScore = results.reduce((sum, r) => sum + r.skinBonusPoints, 0);
    const matchState: MatchState = {
      matchId: started.matchId,
      mode: started.mode,
      theme: started.theme,
      ...(started.topic !== undefined ? { topic: started.topic } : {}),
      phase: "preview",
      currentPromptIndex: started.currentPromptIndex,
      totalPrompts: started.totalPrompts,
      prompts: started.prompts,
      results,
      equippedSkinId: started.equippedSkinId,
      skinBonusActive: started.skinBonusActive,
      baseScore,
      skinBonusScore,
      totalScore: baseScore + skinBonusScore,
      dailyDateUtc: started.dailyDateUtc,
      dailyNumber: started.dailyNumber,
      nextResetAtUtcIso: started.nextResetAtUtcIso,
      startedAtIso: started.startedAtIso,
      promptStartedAtIso: started.startedAtIso,
      completedAtIso: null,
      resumes: started.resumes,
    };
    bridge.matchesById.set(started.matchId, matchState);
    forgetOldMatches(bridge);
    return matchState;
  }

  function matchTagBehavior(matchId: string) {
    return bridge.explicitClientMatchIds.has(matchId)
      ? ({ sendPlayerTag: false, observePlayerTag: false } as const)
      : undefined;
  }

  return {
    async createMatch(input: CreateMatchInput): Promise<MatchState> {
      const explicitForeignClient =
        typeof input.clientId === "string" &&
        input.clientId.length > 0 &&
        input.clientId !== getDeviceId();
      const behavior = explicitForeignClient
        ? ({ sendPlayerTag: false, observePlayerTag: false } as const)
        : undefined;
      let usedClientId: string | undefined;
      let sentAtMs = performance.now();
      const created = await withGuestMovedRetry(
        async (resolvedId) => {
          usedClientId = resolvedId ?? undefined;
          sentAtMs = performance.now();
          return await apiRequest<CreateMatchApiResponse>(
            "/api/matches",
            {
              method: "POST",
              headers: usedClientId ? { "x-shooz-client-id": usedClientId } : undefined,
              body: JSON.stringify({
                mode: input.mode,
                theme: input.theme,
                topic: input.mode === "casual" ? input.topic : undefined,
                equippedSkinId: input.equippedSkinId,
                clientDailyDateUtc: input.mode === "daily"
                  ? input.clientDailyDateUtc ?? input.dailyDateUtc
                  : undefined,
                recentPromptIds: input.mode === "casual" ? input.recentPromptIds : undefined,
                packId: input.packId,
              }),
            },
            options,
            undefined,
            behavior
          );
        },
        () => input.clientId ?? getDeviceId(),
        input.clientId ? () => null : rotateDeviceId
      );

      if (usedClientId) {
        bridge.clientIdsByMatchId.set(created.matchId, usedClientId);
      }
      if (explicitForeignClient) {
        bridge.explicitClientMatchIds.add(created.matchId);
      }
      return rememberMatch(created, [], noteServerClock(serverClock, created.serverNowIso, sentAtMs, performance.now()));
    },

    async resumeMatch(matchId: string): Promise<MatchState> {
      const sentAtMs = performance.now();
      const resumed = await apiRequest<ResumeMatchApiResponse>(
        `/api/matches/${encodeURIComponent(matchId)}/resume`,
        {
          method: "POST",
          headers: getMatchClientHeaders(bridge, matchId),
          body: "{}",
        },
        options,
        undefined,
        matchTagBehavior(matchId)
      );
      const serverOffsetMs = noteServerClock(serverClock, resumed.serverNowIso, sentAtMs, performance.now());
      for (const result of resumed.results) {
        bridge.evaluatedPromptKeys.add(makeEvaluatedPromptKey(matchId, result.promptIndex));
      }
      return rememberMatch(resumed, resumed.results, serverOffsetMs);
    },

    async getMatch(matchId: string): Promise<MatchState | null> {
      try {
        const state = await apiRequest<MatchState>(
          `/api/matches/${encodeURIComponent(matchId)}`,
          { method: "GET", headers: getMatchClientHeaders(bridge, matchId) },
          options,
          undefined,
          matchTagBehavior(matchId)
        );
        bridge.matchesById.set(matchId, state);
        updatePromptIndex(matchId, state.prompts);
        return state;
      } catch (error) {
        if (error instanceof ApiRequestError && error.status === 404) {
          return null;
        }
        throw error;
      }
    },

    async advancePrompt(
      matchId: string,
      fromPromptIndex?: number
    ): Promise<AdvanceMatchPromptResponse> {
      const sentAtMs = performance.now();
      const answer = await apiRequest<AdvanceMatchPromptResponse>(
        `/api/matches/${encodeURIComponent(matchId)}/advance`,
        {
          method: "POST",
          headers: getMatchClientHeaders(bridge, matchId),
          body: JSON.stringify({ fromPromptIndex }),
        },
        options,
        undefined,
        matchTagBehavior(matchId)
      );

      const advanced = {
        ...answer,
        serverOffsetMs: noteServerClock(serverClock, answer.serverNowIso, sentAtMs, performance.now()),
      };
      bridge.timingsByMatchId.set(matchId, {
        currentPromptIndex: advanced.currentPromptIndex,
        serverNowIso: advanced.serverNowIso,
        serverOffsetMs: advanced.serverOffsetMs,
        previewEndsAtIso: advanced.previewEndsAtIso,
        answerDeadlineIso: advanced.answerDeadlineIso,
        answerDurationMs: advanced.answerDurationMs,
      });

      if (advanced.prompt) {
        bridge.promptsById.set(advanced.prompt.id, advanced.prompt);
      }

      const cached = bridge.matchesById.get(matchId);
      if (cached) {
        let nextPrompts = cached.prompts;
        if (advanced.prompt) {
          const copy = [...cached.prompts];
          copy[advanced.currentPromptIndex] = advanced.prompt;
          nextPrompts = copy;
          updatePromptIndex(matchId, nextPrompts);
        }
        bridge.matchesById.set(matchId, {
          ...cached,
          phase: "preview",
          currentPromptIndex: advanced.currentPromptIndex,
          prompts: nextPrompts,
        });
      }

      return advanced;
    },

    getMatchTiming(matchId: string): ServerMatchTiming | null {
      return bridge.timingsByMatchId.get(matchId) ?? null;
    },

    async recordAnswerResult(
      matchId: string,
      result: AnswerEvaluationResult
    ): Promise<MatchState> {
      const evalKey = makeEvaluatedPromptKey(matchId, result.promptIndex);

      // Sync client-detected timeouts to the authoritative server if not already evaluated.
      if (result.timedOut && !bridge.evaluatedPromptKeys.has(evalKey)) {
        try {
          await apiRequest<AnswerEvaluationResult>(
            `/api/matches/${encodeURIComponent(matchId)}/answer`,
            {
              method: "POST",
              headers: getMatchClientHeaders(bridge, matchId),
              body: JSON.stringify({
                promptId: result.promptId,
                rawInput: result.normalizedInput,
                timedOut: true,
                animationId: result.animationId,
              }),
            },
            options,
            undefined,
            matchTagBehavior(matchId)
          );
          bridge.evaluatedPromptKeys.add(evalKey);
        } catch (error) {
          if (
            error instanceof ApiRequestError &&
            error.status === 409 &&
            (error.code === "PROMPT_ALREADY_ANSWERED" ||
              error.code === "MATCH_COMPLETED")
          ) {
            bridge.evaluatedPromptKeys.add(evalKey);
          } else {
            throw error;
          }
        }
      }

      const cached = bridge.matchesById.get(matchId);
      if (cached) {
        const alreadyRecorded = cached.results.some(
          (r) => r.promptIndex === result.promptIndex
        );
        const nextResults = alreadyRecorded
          ? cached.results
          : [...cached.results, result];
        const baseScore = nextResults.reduce((sum, r) => sum + r.basePoints, 0);
        const skinBonusScore = nextResults.reduce(
          (sum, r) => sum + r.skinBonusPoints,
          0
        );
        const updated: MatchState = {
          ...cached,
          phase: "celebrating",
          results: nextResults,
          baseScore,
          skinBonusScore,
          totalScore: baseScore + skinBonusScore,
        };
        bridge.matchesById.set(matchId, updated);
        return updated;
      }

      const fetched = await this.getMatch(matchId);
      if (!fetched) {
        throw new Error(`Match not found: ${matchId}`);
      }
      return fetched;
    },

    async completeMatch(matchId: string, completion?: CompleteMatchOptions): Promise<MatchSummary> {
      let promise = bridge.completionPromisesByMatchId.get(matchId);
      // Giving up is a new question to the server after the match was taken up again.
      const request = JSON.stringify(completion ?? {});
      if (!promise || (completion?.forfeit && completionRequests.get(matchId) !== request)) {
        completionRequests.set(matchId, request);
        promise = apiRequest<CompletedMatchBundle>(
          `/api/matches/${encodeURIComponent(matchId)}/complete`,
          {
            method: "POST",
            headers: getMatchClientHeaders(bridge, matchId),
            body: request,
          },
          options,
          undefined,
          matchTagBehavior(matchId)
        ).then((bundle) => {
          const cached = bridge.matchesById.get(matchId);
          if (cached) {
            const promptKey = makePromptListKey(
              cached.prompts.map((p) => p.id)
            );
            bridge.rareExamplesByPromptKey.set(promptKey, bundle.rareExamples);
            bridge.matchesById.set(matchId, {
              ...cached,
              phase: "summary",
              results: bundle.summary.results,
              completedAtIso: bundle.summary.completedAtIso,
              baseScore: bundle.summary.baseScore,
              skinBonusScore: bundle.summary.skinBonusScore,
              totalScore: bundle.summary.totalScore,
            });
          }
          return bundle;
        });

        bridge.completionPromisesByMatchId.set(matchId, promise);
        const sent = promise;
        promise.catch(() => {
          if (bridge.completionPromisesByMatchId.get(matchId) !== sent) return;
          bridge.completionPromisesByMatchId.delete(matchId);
        });
      }

      const completed = await promise;
      return completed.summary;
    },

    async listRecentMatches(limit = 5): Promise<readonly MatchSummary[]> {
      const safeLimit = Math.max(0, Math.min(50, Math.floor(limit)));
      const query = new URLSearchParams({ limit: String(safeLimit) });
      const data = await withGuestMovedRetry(
        async (clientId) =>
          await apiRequest<{ readonly matches: readonly MatchSummary[] }>(
            `/api/matches?${query}`,
            {
              method: "GET",
              headers: clientId ? { "x-shooz-client-id": clientId } : undefined,
            },
            options
          )
      );
      return data.matches;
    },
  };
}
