import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { POST as advanceRoute } from "@/app/api/matches/[matchId]/advance/route";
import { POST as completeRoute } from "@/app/api/matches/[matchId]/complete/route";
import { POST as resumeRoute } from "@/app/api/matches/[matchId]/resume/route";
import { rankAutocompleteSuggestions } from "@/engine/match";
import { normalizeFootballText } from "@/engine/match/normalize";
import { API_REQUEST_TIMEOUT_MS, apiRequest, createApiRepositories } from "@/repositories/api";
import { createLocalServerStore, createServerTriviaService, loadCuratedDataset, setServerTriviaServiceForTesting } from "@/server/trivia";

const DEVICE = "fd08f555-0c6d-42cc-9e2c-06a771647cbb";
const dataset = loadCuratedDataset();

afterEach(() => {
  setServerTriviaServiceForTesting(undefined);
  vi.useRealTimers();
});

/** What Next.js hands a route for a POST without a body: a stream that is there, but empty. */
function emptyPost(path: string, text?: string) {
  const body = new ReadableStream({
    start(controller) {
      if (text) controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
  return new NextRequest(`http://localhost:3000${path}`, {
    method: "POST", body, duplex: "half", headers: { "x-shooz-client-id": DEVICE },
  } as never);
}

describe("finishing a match over HTTP", () => {
  async function playedMatch() {
    let clock = Date.parse("2026-12-24T07:00:00Z");
    const server = createServerTriviaService({
      store: createLocalServerStore({ persistFilePath: null }), dataset, now: () => clock,
    });
    setServerTriviaServiceForTesting(server);
    const match = await server.createMatch({ mode: "casual", clientId: DEVICE });
    for (let index = 0; index < match.prompts.length; index += 1) {
      const prompt = match.prompts[index]!;
      clock += 3000;
      await server.evaluateAnswer(match.matchId, { promptId: prompt.id, rawInput: "no such player" }, DEVICE);
      if (index < match.prompts.length - 1) await server.advancePrompt(match.matchId, DEVICE, { fromPromptIndex: index });
    }
    return { server, matchId: match.matchId };
  }
  const params = (matchId: string) => ({ params: Promise.resolve({ matchId }) });

  it("a request without a body completes the match and brings the rare examples", async () => {
    const { server, matchId } = await playedMatch();
    const response = await completeRoute(emptyPost(`/api/matches/${matchId}/complete`), params(matchId));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.summary.results).toHaveLength(7);
    expect(Object.keys(body.rareExamples).length).toBeGreaterThan(0);
    expect(await server.listRecentMatches(5, DEVICE)).toHaveLength(1);
  });

  it("advance reads an empty body too, and broken JSON is still refused", async () => {
    const { matchId } = await playedMatch();
    const empty = await advanceRoute(emptyPost(`/api/matches/${matchId}/advance`), params(matchId));
    expect((await empty.json()).error.code).toBe("NO_MORE_PROMPTS");
    const broken = await completeRoute(emptyPost(`/api/matches/${matchId}/complete`, "{oops"), params(matchId));
    expect((await broken.json()).error.code).toBe("INVALID_JSON");
  });

  it("the client always sends a body", async () => {
    const fetchImpl = vi.fn(async () => Response.json({ summary: {}, rareExamples: {} }));
    await createApiRepositories({ fetchImpl }).matchRepo.completeMatch("m");
    expect((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].body).toBe("{}");
  });
});

describe("resuming a Daily over HTTP", () => {
  async function startDaily(mode: "daily" | "casual" = "daily") {
    const clock = { ms: Date.parse("2026-12-24T07:00:00Z") };
    const server = createServerTriviaService({
      store: createLocalServerStore({ persistFilePath: null }), dataset, now: () => clock.ms,
    });
    setServerTriviaServiceForTesting(server);
    return { server, clock, match: await server.createMatch({ mode, clientId: DEVICE }) };
  }
  const resume = (matchId: string, clientId = DEVICE) =>
    resumeRoute(
      new NextRequest(`http://localhost:3000/api/matches/${matchId}/resume`, { method: "POST", headers: { "x-shooz-client-id": clientId } }),
      { params: Promise.resolve({ matchId }) }
    );

  it("returns the same deadlines for a prompt that is still open, however often it is asked", async () => {
    const { clock, match } = await startDaily();
    clock.ms += 9000;
    for (let i = 0; i < 2; i += 1) {
      const response = await resume(match.matchId);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        currentPromptIndex: 0, results: [], answerDeadlineIso: match.answerDeadlineIso,
        serverNowIso: new Date(clock.ms).toISOString(),
      });
    }
  });

  it("a prompt that ran out costs that prompt only, and the misses add up to a full Daily", async () => {
    const { server, clock, match } = await startDaily();
    for (let i = 0; i < 7; i += 1) {
      clock.ms += 60_000;
      const body = await (await resume(match.matchId)).json();
      expect(body.results).toHaveLength(i + 1);
      expect(body.currentPromptIndex).toBe(Math.min(i + 1, 6));
    }
    expect((await server.completeMatch(match.matchId, {}, DEVICE)).summary).toMatchObject({ totalPrompts: 7, totalScore: 0 });
    expect((await (await resume(match.matchId)).json()).error.code).toBe("MATCH_COMPLETED");
  });

  it("is refused for another device and for Casual", async () => {
    const { match } = await startDaily();
    expect((await resume(match.matchId, "11111111-1111-4111-8111-111111111111")).status).toBe(403);
    const casual = await startDaily("casual");
    expect((await (await resume(casual.match.matchId)).json()).error.code).toBe("RESUME_NOT_SUPPORTED");
  });

  it("the client remembers what was already played", async () => {
    const { server, clock, match } = await startDaily();
    clock.ms += 3000;
    const right = dataset.prompts.find((p) => p.id === match.prompts[0]!.id)!.answers[0]!.canonicalName;
    const { totalPoints } = await server.evaluateAnswer(match.matchId, { promptId: match.prompts[0]!.id, rawInput: right }, DEVICE);
    const fetchImpl = (async (url: string) => resume(url.split("/").at(-2)!)) as unknown as typeof fetch;
    const { matchRepo } = createApiRepositories({ fetchImpl });
    expect(await matchRepo.resumeMatch!(match.matchId)).toMatchObject({ currentPromptIndex: 1, totalScore: totalPoints });
  });
});

describe("API client", () => {
  it("a request without an answer ends in an error, so Retry can appear", async () => {
    vi.useFakeTimers();
    const fetchImpl = ((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
      })) as typeof fetch;
    const outcome = expect(apiRequest("/api/x", {}, { fetchImpl })).rejects.toMatchObject({ code: "REQUEST_TIMEOUT" });
    await vi.advanceTimersByTimeAsync(API_REQUEST_TIMEOUT_MS);
    await outcome;
  });

  it("does not keep every match of a long session", async () => {
    let clockMs = Date.parse("2027-01-02T12:00:00Z");
    const server = createServerTriviaService({
      store: createLocalServerStore({ persistFilePath: null }),
      dataset,
      now: () => clockMs,
    });
    const fetchImpl = (async (url: string, init: RequestInit) => {
      const input = JSON.parse(String(init.body));
      if (url.endsWith("/complete")) {
        return Response.json(await server.completeMatch(url.split("/").at(-2)!, input, DEVICE));
      }
      if (url.endsWith("/answer")) {
        return Response.json(await server.evaluateAnswer(url.split("/").at(-2)!, input, DEVICE));
      }
      return Response.json(await server.createMatch(input));
    }) as unknown as typeof fetch;
    const { matchRepo, triviaRepo, bridge } = createApiRepositories({ fetchImpl });
    let promptIds: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      const match = await matchRepo.createMatch({ mode: "casual", theme: "matchday", equippedSkinId: null, clientId: DEVICE });
      if (i === 19) {
        clockMs += 4_000;
        await triviaRepo.evaluateAnswer({
          matchId: match.matchId,
          mode: "casual",
          promptId: match.prompts[0]!.id,
          promptIndex: 0,
          rawInput: "wrong",
          submittedAtMs: clockMs,
          equippedSkinId: null,
        });
      }
      await matchRepo.completeMatch(match.matchId, { forfeit: true });
      promptIds = match.prompts.map((prompt) => prompt.id);
    }
    const { promptsById, ...perMatch } = bridge;
    expect(promptsById.size).toBeLessThanOrEqual(dataset.prompts.length);
    for (const [name, kept] of Object.entries(perMatch)) expect(kept.size, name).toBeLessThanOrEqual(4);
    expect(Object.keys(await triviaRepo.getPostMatchRareExamples("casual", promptIds)).length).toBeGreaterThan(0);
  });
});

describe("local JSON store", () => {
  it("leaves the file alone while another instance holds the lock, and saves the change later", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fk-store-")), file = join(dir, "state.json"), lock = `${file}.lock`;
    try {
      const store = createLocalServerStore({ persistFilePath: file });
      const server = createServerTriviaService({ store, dataset });
      writeFileSync(lock, "{}");
      const first = await server.createMatch({ mode: "casual", clientId: DEVICE });
      expect(existsSync(file)).toBe(false);
      expect(existsSync(lock)).toBe(true);
      expect(await store.getMatch(first.matchId)).not.toBeNull();
      rmSync(lock);
      const second = await server.createMatch({ mode: "casual", clientId: DEVICE });
      expect(Object.keys(JSON.parse(readFileSync(file, "utf-8")).matches).sort()).toEqual([first.matchId, second.matchId].sort());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("autocomplete and answers agree", () => {
  it("every alias a player can pick for a right answer is accepted", () => {
    const refused: string[] = [];
    for (const prompt of dataset.prompts) {
      const answers = new Map(prompt.answers.map((a) => [a.normalizedCanonical, a]));
      for (const entity of dataset.entities) {
        const answer = entity.category === prompt.answerEntityType ? answers.get(entity.normalizedCanonical) : undefined;
        if (!answer) continue;
        const accepted = new Set([answer.canonicalName, ...answer.aliases].map(normalizeFootballText));
        for (const alias of entity.aliases) {
          if (accepted.has(normalizeFootballText(alias))) continue;
          const pick = rankAutocompleteSuggestions(alias, dataset.entities, { limit: 8, category: entity.category, context: prompt.context })
            .find((s) => s.entity.id === entity.id);
          const sent = pick && (pick.matchedAlias ?? entity.canonicalName);
          if (sent && !accepted.has(normalizeFootballText(sent))) refused.push(`${prompt.id}: ${sent}`);
        }
      }
    }
    expect(refused).toEqual([]);
  });
});
