import { PLAYER_TAG_HEADER } from "@/contracts/account";
import type {
  DailyAlreadyPlayedDetails,
  DailyDateRolledDetails,
  DailyInProgressDetails,
  PostMatchRareExample,
} from "@/contracts/repositories";
import type {
  MatchState,
  MatchSummary,
  TriviaPromptPublic,
} from "@/contracts/trivia";
import { getDeviceId, rotateDeviceId } from "@/repositories/local/deviceId";
import {
  clearPlayerBrowserData,
  emitIdentityEvent,
  getCurrentPlayerTag,
  isIdentityEventCode,
  observePlayerTagFromResponse,
  registerPlayerMemoryCleaner,
  setCurrentPlayerTag,
} from "./clientIdentity";

export class ApiRequestError<Details extends object = Readonly<Record<string, unknown>>> extends Error {
  readonly status: number;
  readonly code: string;

  constructor(
    status: number,
    code: string,
    message: string,
    readonly details?: Details
  ) {
    super(message);
    this.name = "ApiRequestError";
    this.status = status;
    this.code = code;
  }
}

export class DailyDateRolledError extends ApiRequestError<DailyDateRolledDetails> {
  declare readonly code: "DAILY_DATE_ROLLED";
  declare readonly details: DailyDateRolledDetails;

  constructor(message: string, details: DailyDateRolledDetails) {
    super(409, "DAILY_DATE_ROLLED", message, details);
    this.name = "DailyDateRolledError";
  }
}

export class DailyAlreadyPlayedError extends ApiRequestError<DailyAlreadyPlayedDetails> {
  declare readonly code: "DAILY_ALREADY_PLAYED";
  declare readonly details: DailyAlreadyPlayedDetails;

  constructor(message: string, details: DailyAlreadyPlayedDetails) {
    super(409, "DAILY_ALREADY_PLAYED", message, details);
    this.name = "DailyAlreadyPlayedError";
  }
}

export class DailyInProgressError extends ApiRequestError<DailyInProgressDetails> {
  declare readonly code: "DAILY_IN_PROGRESS";
  declare readonly details: DailyInProgressDetails;

  constructor(message: string, details: DailyInProgressDetails) {
    super(409, "DAILY_IN_PROGRESS", message, details);
    this.name = "DailyInProgressError";
  }
}

export interface ApiClientOptions {
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
}

export interface ApiRequestBehavior {
  /** Whether to attach `x-shooz-player-tag` on mutating requests (default true). */
  readonly sendPlayerTag?: boolean;
  /** Whether to inspect `x-shooz-player-tag` from the response (default true). */
  readonly observePlayerTag?: boolean;
}

const MAX_CLOCK_GUESS_MS = 500;

/** The server's clock is somewhere between these two offsets to `performance.now()`. */
export interface ServerClock {
  current: { readonly low: number; readonly high: number } | null;
}

/**
 * The server read its clock at some moment between sending and receiving. Every answer narrows that
 * down, so one slow answer does not give the player more seconds than the server does.
 */
export function noteServerClock(
  clock: ServerClock,
  serverNowIso: string | undefined,
  sentAtMs: number,
  receivedAtMs: number
): number | undefined {
  const serverNowMs = Date.parse(serverNowIso ?? "");
  if (!Number.isFinite(serverNowMs)) return undefined;
  const sample = { low: serverNowMs - receivedAtMs, high: serverNowMs - sentAtMs };
  const known = clock.current;
  const low = Math.max(sample.low, known?.low ?? -Infinity);
  const high = Math.min(sample.high, known?.high ?? Infinity);
  // They do not meet when one of the clocks jumped, for example while the device slept.
  clock.current = low <= high ? { low, high } : sample;
  // Not much later than the earliest possible time: after one slow answer nobody knows where the
  // time went, and a clock that runs ahead would take seconds away from the player.
  return Math.min((clock.current.low + clock.current.high) / 2, clock.current.low + MAX_CLOCK_GUESS_MS);
}

/** A request that hangs must end in an error, or the match waits without ever offering Retry. */
export const API_REQUEST_TIMEOUT_MS = 10_000;
/** The current match and the few before it. Older ones are not read again in this session. */
const MAX_REMEMBERED_MATCHES = 4;

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export interface ServerMatchTiming {
  readonly currentPromptIndex: number;
  /** Server clock at the moment of the response. A retried advance returns the original, older deadlines. */
  readonly serverNowIso?: string;
  /** Server time minus this browser's `performance.now()`, from the fastest answers so far. */
  readonly serverOffsetMs?: number;
  readonly previewEndsAtIso: string;
  readonly answerDeadlineIso: string;
  readonly answerDurationMs: number;
}

export interface CompletedMatchBundle {
  readonly summary: MatchSummary;
  readonly rareExamples: Readonly<Record<string, PostMatchRareExample>>;
}

export interface ApiMatchSessionBridge {
  readonly clientIdsByMatchId: Map<string, string>;
  /** Matches created with an explicit foreign `clientId` override (multi-device tests). */
  readonly explicitClientMatchIds: Set<string>;
  readonly matchesById: Map<string, MatchState>;
  readonly timingsByMatchId: Map<string, ServerMatchTiming>;
  readonly promptsById: Map<string, TriviaPromptPublic>;
  readonly evaluatedPromptKeys: Set<string>;
  readonly matchIdByPromptKey: Map<string, string>;
  readonly completionPromisesByMatchId: Map<
    string,
    Promise<CompletedMatchBundle>
  >;
  readonly rareExamplesByPromptKey: Map<
    string,
    Readonly<Record<string, PostMatchRareExample>>
  >;
}

export function createApiMatchSessionBridge(): ApiMatchSessionBridge {
  return {
    clientIdsByMatchId: new Map(),
    explicitClientMatchIds: new Set(),
    matchesById: new Map(),
    timingsByMatchId: new Map(),
    promptsById: new Map(),
    evaluatedPromptKeys: new Set(),
    matchIdByPromptKey: new Map(),
    completionPromisesByMatchId: new Map(),
    rareExamplesByPromptKey: new Map(),
  };
}

export function clearApiMatchSessionBridge(bridge: ApiMatchSessionBridge): void {
  bridge.clientIdsByMatchId.clear();
  bridge.explicitClientMatchIds.clear();
  bridge.matchesById.clear();
  bridge.timingsByMatchId.clear();
  bridge.promptsById.clear();
  bridge.evaluatedPromptKeys.clear();
  bridge.matchIdByPromptKey.clear();
  bridge.completionPromisesByMatchId.clear();
  bridge.rareExamplesByPromptKey.clear();
}

export function getMatchClientHeaders(bridge: ApiMatchSessionBridge, matchId: string): HeadersInit | undefined {
  const clientId = bridge.clientIdsByMatchId.get(matchId) ?? getDeviceId();
  return clientId ? { "x-shooz-client-id": clientId } : undefined;
}

/** Drops everything kept for older matches, so a long session does not grow. */
export function forgetOldMatches(bridge: ApiMatchSessionBridge): void {
  const matches = [...bridge.matchesById.values()];
  for (const match of matches.slice(0, Math.max(0, matches.length - MAX_REMEMBERED_MATCHES))) {
    const { matchId } = match;
    bridge.matchesById.delete(matchId);
    bridge.clientIdsByMatchId.delete(matchId);
    bridge.explicitClientMatchIds.delete(matchId);
    bridge.timingsByMatchId.delete(matchId);
    bridge.completionPromisesByMatchId.delete(matchId);
    const total = Math.max(match.totalPrompts, match.prompts.length);
    for (let index = 0; index < total; index += 1) {
      bridge.evaluatedPromptKeys.delete(makeEvaluatedPromptKey(matchId, index));
    }
    for (const [key, mappedId] of bridge.matchIdByPromptKey.entries()) {
      if (mappedId === matchId) {
        bridge.matchIdByPromptKey.delete(key);
        bridge.rareExamplesByPromptKey.delete(key);
      }
    }
  }
}

let defaultBridge: ApiMatchSessionBridge | null = null;

registerPlayerMemoryCleaner(() => {
  if (defaultBridge) {
    clearApiMatchSessionBridge(defaultBridge);
  }
});

export function getDefaultApiSessionBridge(): ApiMatchSessionBridge {
  if (!defaultBridge) {
    defaultBridge = createApiMatchSessionBridge();
  }
  return defaultBridge;
}

export function makePromptListKey(promptIds: readonly string[]): string {
  return promptIds.join(",");
}

export function makeEvaluatedPromptKey(
  matchId: string,
  promptIndex: number
): string {
  return `${matchId}::${promptIndex}`;
}

/**
 * Retries a guest request once with a newly rotated device ID if the server answers
 * 409 `GUEST_MOVED` (e.g. after a lost `bring` response). Never loops more than once.
 */
export async function withGuestMovedRetry<T>(
  run: (deviceId: string | null) => Promise<T>,
  getId: () => string | null = getDeviceId,
  rotateId: () => string | null = rotateDeviceId
): Promise<T> {
  const initialId = getId();
  try {
    return await run(initialId);
  } catch (error) {
    if (
      error instanceof ApiRequestError &&
      error.status === 409 &&
      error.code === "GUEST_MOVED"
    ) {
      // Another tab may have taken a new id already; both must use the same one.
      const storedId = getId();
      const nextId = storedId !== initialId ? storedId : rotateId();
      if (nextId && nextId !== initialId) {
        clearPlayerBrowserData();
        setCurrentPlayerTag(null);
        return await run(nextId);
      }
    }
    throw error;
  }
}

export async function apiRequest<T>(
  path: string,
  init: RequestInit = {},
  options: ApiClientOptions = {},
  onResponse?: (response: Response) => void,
  behavior: ApiRequestBehavior = {}
): Promise<T> {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== "function") {
    throw new ApiRequestError(
      0,
      "FETCH_UNAVAILABLE",
      "Fetch API is not available in this environment."
    );
  }

  const baseUrl = (options.baseUrl ?? "").replace(/\/$/, "");
  const url = `${baseUrl}${path}`;

  const headers = new Headers(init.headers);
  if (init.body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  const method = (init.method ?? "GET").toUpperCase();
  if (
    behavior.sendPlayerTag !== false &&
    !SAFE_METHODS.has(method) &&
    !headers.has(PLAYER_TAG_HEADER)
  ) {
    const tag = getCurrentPlayerTag();
    if (tag) {
      headers.set(PLAYER_TAG_HEADER, tag);
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), API_REQUEST_TIMEOUT_MS);
  try {
    return await readResponse<T>(
      await fetchFn(url, { ...init, headers, cache: "no-store", signal: controller.signal }),
      onResponse,
      behavior
    );
  } catch (error) {
    if (controller.signal.aborted) {
      throw new ApiRequestError(0, "REQUEST_TIMEOUT", "The server took too long to answer.");
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function readResponse<T>(
  response: Response,
  onResponse?: (response: Response) => void,
  behavior: ApiRequestBehavior = {}
): Promise<T> {
  if (!response.ok) {
    let code = "REQUEST_FAILED";
    let message = `Request failed with status ${response.status}.`;
    let details: Readonly<Record<string, unknown>> | undefined;
    try {
      const errorPayload = (await response.json()) as {
        error?: { code?: string; message?: string; details?: Readonly<Record<string, unknown>> };
      };
      if (errorPayload?.error?.code) {
        code = errorPayload.error.code;
      }
      if (errorPayload?.error?.message) {
        message = errorPayload.error.message;
      }
      details = errorPayload?.error?.details;
    } catch {
      // Fall back to generic status message when response body is not JSON.
    }

    if (isIdentityEventCode(code)) {
      emitIdentityEvent({ code, message });
    }

    if (response.status === 409) {
      if (code === "DAILY_DATE_ROLLED" && typeof details?.serverDailyDateUtc === "string") {
        throw new DailyDateRolledError(message, { serverDailyDateUtc: details.serverDailyDateUtc });
      }
      if (code === "DAILY_IN_PROGRESS") {
        const matchId =
          typeof details?.matchId === "string"
            ? details.matchId
            : typeof details?.existingMatchId === "string"
              ? details.existingMatchId
              : null;
        if (matchId) {
          throw new DailyInProgressError(message, {
            matchId,
            existingMatchId: matchId,
          });
        }
      }
      if (code === "DAILY_ALREADY_PLAYED") {
        const existingMatchId =
          typeof details?.existingMatchId === "string"
            ? details.existingMatchId
            : typeof details?.matchId === "string"
              ? details.matchId
              : null;
        if (existingMatchId) {
          throw new DailyAlreadyPlayedError(message, {
            existingMatchId,
            matchId: existingMatchId,
            ...(details?.summary ? { summary: details.summary as MatchSummary } : {}),
          });
        }
      }
    }
    throw new ApiRequestError(response.status, code, message, details);
  }

  if (behavior.observePlayerTag !== false) {
    observePlayerTagFromResponse(response);
  }
  onResponse?.(response);
  return (await response.json()) as T;
}
