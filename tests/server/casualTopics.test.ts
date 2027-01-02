import { NextRequest } from "next/server";
import { afterEach, describe, expect, it } from "vitest";
import { POST as createMatchRoute } from "@/app/api/matches/route";
import {
  DEFAULT_QUESTION_TOPIC,
  QUESTION_TOPICS,
  QUESTION_TOPIC_METADATA,
  type QuestionTopic,
} from "@/contracts/game";
import { formatMatchShareText } from "@/engine/match/shareResult";
import { findAnswer } from "@/engine/match/findAnswer";
import { buildMatchHint } from "@/engine/match/matchHint";
import { normalizeFootballText } from "@/engine/match/normalize";
import { createLocalUserPreferencesRepository } from "@/repositories/local/userPreferencesRepository";
import { loadCuratedDataset } from "@/server/trivia/datasetLoader";
import {
  createLocalServerStore,
  createServerTriviaService,
  setServerTriviaServiceForTesting,
} from "@/server/trivia/serverTriviaService";

const CLIENT_A = "11111111-1111-4111-8111-111111111111";

function createSeededRng(seed = 42): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

describe("Casual Question Topics — backend contracts, selection & security", () => {
  it("selects strictly matching answerEntityType prompts for every focused topic and excludes today's Daily", async () => {
    const dataset = loadCuratedDataset();
    const fixedNow = new Date("2027-01-02T12:00:00Z");
    const service = createServerTriviaService({
      dataset,
      store: createLocalServerStore({ persistFilePath: null }),
      now: fixedNow,
      rng: createSeededRng(7),
    });

    const dailyIds = new Set(
      service.getDailyPack("2027-01-02").map((p) => p.id)
    );

    const focusedTopics: readonly Exclude<QuestionTopic, "general">[] = [
      "club",
      "national_team",
      "player",
      "manager",
    ];

    for (const topic of focusedTopics) {
      const expectedEntity = QUESTION_TOPIC_METADATA[topic].answerEntityType;
      const created = await service.createMatch({
        mode: "casual",
        theme: "matchday",
        topic,
        clientId: CLIENT_A,
      });

      expect(created.topic).toBe(topic);
      expect(created.prompts).toHaveLength(7);
      const ids = new Set(created.prompts.map((p) => p.id));
      expect(ids.size).toBe(7);

      for (const prompt of created.prompts) {
        expect(prompt.answerEntityType).toBe(expectedEntity);
        expect(dailyIds.has(prompt.id)).toBe(false);
      }
    }
  });

  it("defaults Casual topic to general when omitted and rejects invalid or non-Casual topics", async () => {
    const service = createServerTriviaService({
      store: createLocalServerStore({ persistFilePath: null }),
      now: new Date("2027-01-02T12:00:00Z"),
      rng: createSeededRng(11),
    });

    const created = await service.createMatch({
      mode: "casual",
      theme: "matchday",
      clientId: CLIENT_A,
    });
    expect(created.topic).toBe(DEFAULT_QUESTION_TOPIC);

    await expect(
      service.createMatch({
        mode: "casual",
        theme: "matchday",
        topic: "stadiums" as unknown as QuestionTopic,
        clientId: CLIENT_A,
      })
    ).rejects.toMatchObject({ statusCode: 400, code: "INVALID_TOPIC" });

    await expect(
      service.createMatch({
        mode: "daily",
        theme: "matchday",
        topic: "club",
        clientId: CLIENT_A,
      })
    ).rejects.toMatchObject({ statusCode: 400, code: "TOPIC_NOT_ALLOWED" });

    await expect(
      service.createMatch({
        mode: "ranked",
        theme: "matchday",
        topic: "player",
        clientId: CLIENT_A,
        callerKind: "account",
      })
    ).rejects.toMatchObject({ statusCode: 400, code: "TOPIC_NOT_ALLOWED" });
  });

  it("orders Casual prompts longest-unseen first across consecutive matches (D9)", async () => {
    const dataset = loadCuratedDataset();
    const service = createServerTriviaService({
      dataset,
      store: createLocalServerStore({ persistFilePath: null }),
      now: new Date("2027-01-02T12:00:00Z"),
      rng: createSeededRng(19),
    });

    // Clubs has >= 70 non-daily prompts, so 8 consecutive matches (56 prompts) must have 0 repeats.
    const seen = new Set<string>();
    for (let i = 0; i < 8; i += 1) {
      const match = await service.createMatch({
        mode: "casual",
        theme: "matchday",
        topic: "club",
        clientId: CLIENT_A,
      });
      for (const prompt of match.prompts) {
        expect(seen.has(prompt.id)).toBe(false);
        seen.add(prompt.id);
      }
    }
    expect(seen.size).toBe(56);
  });

  it("preserves PB15 exact 2 festive questions in winter General Casual while never forcing festive slots in focused topics (D6)", async () => {
    const dataset = loadCuratedDataset();
    const festiveIds = new Set(
      dataset.prompts.filter((p) => p.festivePool).map((p) => p.id)
    );
    const service = createServerTriviaService({
      dataset,
      store: createLocalServerStore({ persistFilePath: null }),
      now: new Date("2026-12-20T12:00:00Z"),
      rng: createSeededRng(23),
    });

    // General Casual in winter must have exactly 2 festive prompts.
    const generalMatch = await service.createMatch({
      mode: "casual",
      theme: "christmas",
      topic: "general",
      clientId: CLIENT_A,
    });
    const generalFestiveCount = generalMatch.prompts.filter((p) =>
      festiveIds.has(p.id)
    ).length;
    expect(generalFestiveCount).toBe(2);

    // National Teams has 0 festive country prompts: must still return 7 valid country prompts and 0 off-topic festive prompts.
    const ntMatch = await service.createMatch({
      mode: "casual",
      theme: "christmas",
      topic: "national_team",
      clientId: CLIENT_A,
    });
    expect(ntMatch.prompts).toHaveLength(7);
    expect(
      ntMatch.prompts.every((p) => p.answerEntityType === "country")
    ).toBe(true);
    expect(ntMatch.prompts.filter((p) => festiveIds.has(p.id))).toHaveLength(0);

    // Players has 12 festive player prompts: winter focused match should cap festive prompts at <= 2.
    const playerMatch = await service.createMatch({
      mode: "casual",
      theme: "christmas",
      topic: "player",
      clientId: CLIENT_A,
    });
    expect(
      playerMatch.prompts.every((p) => p.answerEntityType === "player")
    ).toBe(true);
    expect(
      playerMatch.prompts.filter((p) => festiveIds.has(p.id)).length
    ).toBeLessThanOrEqual(2);
  });

  it("closes early-forfeit rare-example leak in Casual (D7)", async () => {
    const dataset = loadCuratedDataset();
    let clockMs = Date.parse("2027-01-02T12:00:00Z");
    const service = createServerTriviaService({
      dataset,
      store: createLocalServerStore({ persistFilePath: null }),
      now: () => clockMs,
      rng: createSeededRng(31),
    });

    // Case 1: immediate forfeit before answering any question -> 0 rare examples leaked.
    const match0 = await service.createMatch({
      mode: "casual",
      theme: "matchday",
      topic: "club",
      clientId: CLIENT_A,
    });
    const completed0 = await service.completeMatch(
      match0.matchId,
      { forfeit: true },
      CLIENT_A
    );
    expect(completed0.summary.topic).toBe("club");
    expect(Object.keys(completed0.rareExamples)).toHaveLength(0);

    // Case 2: answer 2 prompts then forfeit -> rare examples returned ONLY for those 2 played prompts.
    const match2 = await service.createMatch({
      mode: "casual",
      theme: "matchday",
      topic: "player",
      clientId: CLIENT_A,
    });
    clockMs += 4_000;
    await service.evaluateAnswer(
      match2.matchId,
      { promptId: match2.prompts[0]!.id, rawInput: "wrong answer" },
      CLIENT_A
    );
    await service.advancePrompt(match2.matchId, CLIENT_A, { fromPromptIndex: 0 });
    clockMs += 4_000;
    await service.evaluateAnswer(
      match2.matchId,
      { promptId: match2.prompts[1]!.id, rawInput: "wrong answer" },
      CLIENT_A
    );
    const completed2 = await service.completeMatch(
      match2.matchId,
      { forfeit: true },
      CLIENT_A
    );
    const leakedKeys = Object.keys(completed2.rareExamples);
    expect(leakedKeys).toHaveLength(2);
    expect(leakedKeys).toContain(match2.prompts[0]!.id);
    expect(leakedKeys).toContain(match2.prompts[1]!.id);
    for (const unplayed of match2.prompts.slice(2)) {
      expect(completed2.rareExamples[unplayed.id]).toBeUndefined();
    }
  });

  it("formats share text with topic label for focused Casual matches and preserves General format", () => {
    const baseSummary = {
      matchId: "m-1",
      mode: "casual" as const,
      totalPrompts: 7,
      correctCount: 5,
      baseScore: 250,
      skinBonusScore: 0,
      totalScore: 250,
      maxBaseScore: 700,
      skinBonusActive: true,
      equippedSkinId: null,
      shoozCoinsEarned: 45,
      gachaTicketsEarned: 0,
      results: [],
      dailyDateUtc: null,
      completedAtIso: "2027-01-02T12:00:00Z",
    };

    expect(
      formatMatchShareText({ ...baseSummary, topic: "general" }).split("\n")[0]
    ).toBe("Shooz — Casual Mode");
    expect(
      formatMatchShareText({ ...baseSummary, topic: "club" }).split("\n")[0]
    ).toBe("Shooz — Casual Mode · Clubs");
    expect(
      formatMatchShareText({ ...baseSummary, topic: "national_team" }).split(
        "\n"
      )[0]
    ).toBe("Shooz — Casual Mode · National Teams");
  });

  it("persists and sanitizes lastCasualTopic in UserPreferences", async () => {
    const backing = new Map<string, string>();
    const repo = createLocalUserPreferencesRepository({
      getItem: (key) => backing.get(key) ?? null,
      setItem: (key, val) => {
        backing.set(key, val);
      },
      removeItem: (key) => {
        backing.delete(key);
      },
    });

    for (const topic of QUESTION_TOPICS) {
      const saved = await repo.savePreferences({ lastCasualTopic: topic });
      expect(saved.lastCasualTopic).toBe(topic);
    }

    // Corrupt persisted value is safely dropped during sanitization.
    backing.set(
      "shooz:user_preferences:v1",
      JSON.stringify({ lastCasualTopic: "bogus_topic" })
    );
    const loaded = await repo.getPreferences();
    expect(loaded.lastCasualTopic).toBeUndefined();
  });

  it("generates a valid hint for every prompt across all 287 prompts and resolves shared name Artur Jorge", () => {
    const dataset = loadCuratedDataset();
    for (const prompt of dataset.prompts) {
      const hint = buildMatchHint(prompt);
      expect(hint, prompt.id).not.toBeNull();
      expect(hint!.trim().length, prompt.id).toBeGreaterThan(0);
    }

    const ecPrompt = dataset.prompts.find(
      (p) => p.id === "prompt-european-cup-winning-managers-1956-1992"
    )!;
    const libPrompt = dataset.prompts.find(
      (p) => p.id === "prompt-libertadores-winning-managers-2000-2024"
    )!;
    expect(
      findAnswer(ecPrompt.answers, normalizeFootballText("Artur Jorge"))?.canonicalName
    ).toBe("Artur Jorge (1946)");
    expect(
      findAnswer(libPrompt.answers, normalizeFootballText("Artur Jorge"))?.canonicalName
    ).toBe("Artur Jorge (1972)");
  });

  describe("POST /api/matches topic validation & packId isolation", () => {
    afterEach(() => {
      setServerTriviaServiceForTesting(undefined);
    });

    it("validates topic on POST /api/matches and keeps client packId ineffective", async () => {
      const dataset = loadCuratedDataset();
      const service = createServerTriviaService({
        dataset,
        store: createLocalServerStore({ persistFilePath: null }),
        now: new Date("2027-01-02T12:00:00Z"),
        rng: createSeededRng(77),
      });
      setServerTriviaServiceForTesting(service);

      const post = (body: Record<string, unknown>) =>
        createMatchRoute(
          new NextRequest("http://localhost:3000/api/matches", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              origin: "http://localhost:3000",
              "x-shooz-client-id": CLIENT_A,
            },
            body: JSON.stringify(body),
          })
        );

      // Valid focused Casual topic + ignored client packId
      const okRes = await post({
        mode: "casual",
        theme: "matchday",
        topic: "club",
        packId: "christmas",
      });
      expect(okRes.status).toBe(201);
      const okJson = await okRes.json();
      expect(okJson.topic).toBe("club");
      expect(okJson.prompts).toHaveLength(7);
      expect(
        okJson.prompts.every(
          (p: { answerEntityType?: string }) => p.answerEntityType === "club"
        )
      ).toBe(true);

      // Invalid topic -> 400 INVALID_TOPIC
      const badTopicRes = await post({
        mode: "casual",
        theme: "matchday",
        topic: "goalkeepers",
      });
      expect(badTopicRes.status).toBe(400);
      expect((await badTopicRes.json()).error.code).toBe("INVALID_TOPIC");

      // Focused topic on Daily -> 400 TOPIC_NOT_ALLOWED
      const dailyTopicRes = await post({
        mode: "daily",
        theme: "matchday",
        topic: "player",
      });
      expect(dailyTopicRes.status).toBe(400);
      expect((await dailyTopicRes.json()).error.code).toBe("TOPIC_NOT_ALLOWED");
    });
  });
});
