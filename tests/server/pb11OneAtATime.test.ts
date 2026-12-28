// @vitest-environment node
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GET as getDailyStatusRoute } from "@/app/api/matches/daily-status/route";
import {
  GET as listMatchesRoute,
  POST as createMatchRoute,
} from "@/app/api/matches/route";
import { GET as getMatchRoute } from "@/app/api/matches/[matchId]/route";
import { POST as advanceMatchRoute } from "@/app/api/matches/[matchId]/advance/route";
import { POST as answerMatchRoute } from "@/app/api/matches/[matchId]/answer/route";
import { POST as completeMatchRoute } from "@/app/api/matches/[matchId]/complete/route";
import { POST as resumeMatchRoute } from "@/app/api/matches/[matchId]/resume/route";
import { POST as createReportRoute } from "@/app/api/reports/route";
import { MATCH_CONFIG } from "@/contracts/game";
import { closeDb } from "@/db";
import { resetAuthForTesting } from "@/server/auth";
import {
  createLocalServerStore,
  createServerTriviaService,
  loadCuratedDataset,
  setServerTriviaServiceForTesting,
} from "@/server/trivia";

const DEVICE_A = "14f8422c-53e9-4734-9b39-033bd511f232";
const ORIGIN = "http://localhost:3000";

function assertNoUnseenLeak(
  payload: unknown,
  unseenPrompts: readonly { readonly id: string; readonly promptText: string }[],
  label: string
): void {
  const json = JSON.stringify(payload);
  for (const prompt of unseenPrompts) {
    expect(json, `${label} must not leak prompt id ${prompt.id}`).not.toContain(
      prompt.id
    );
    expect(
      json,
      `${label} must not leak prompt text of ${prompt.id}`
    ).not.toContain(prompt.promptText);
  }
}

describe("PB11 Part A: One question at a time (Daily & Casual) + no-DB guard", () => {
  afterEach(async () => {
    setServerTriviaServiceForTesting(undefined);
    resetAuthForTesting();
    vi.unstubAllEnvs();
    await closeDb();
  });

  it("reveals Daily prompts strictly one at a time across every endpoint and hides unreached prompts on forfeit", async () => {
    const dataset = loadCuratedDataset();
    let clockMs = Date.parse("2026-12-29T10:00:00.000Z");
    const store = createLocalServerStore({ persistFilePath: null });
    const service = createServerTriviaService({
      dataset,
      store,
      now: () => clockMs,
      rng: () => 0.25,
    });
    setServerTriviaServiceForTesting(service);

    const expectedDaily = service.getDailyPack("2026-12-29");
    expect(expectedDaily).toHaveLength(7);

    // 1. createMatch returns only prompt 0; prompts 1..6 never appear in JSON
    const createRes = await createMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-shooz-client-id": DEVICE_A,
        },
        body: JSON.stringify({
          mode: "daily",
          theme: "matchday",
          clientDailyDateUtc: "2026-12-29",
        }),
      })
    );
    expect(createRes.status).toBe(201);
    const created = await createRes.json();
    expect(created.totalPrompts).toBe(7);
    expect(created.prompts).toHaveLength(1);
    expect(created.prompts[0].id).toBe(expectedDaily[0]!.id);
    assertNoUnseenLeak(created, expectedDaily.slice(1), "createMatch");

    // 2. GET /api/matches/[matchId] also returns only prompt 0
    const get0Res = await getMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches/${created.matchId}`, {
        headers: { "x-shooz-client-id": DEVICE_A },
      }),
      { params: Promise.resolve({ matchId: created.matchId }) }
    );
    expect(get0Res.status).toBe(200);
    const get0 = await get0Res.json();
    expect(get0.totalPrompts).toBe(7);
    expect(get0.prompts).toHaveLength(1);
    assertNoUnseenLeak(get0, expectedDaily.slice(1), "getMatch@0");

    // 3. Answer prompt 0, then advance -> returns prompt 1 (also on idempotent retry)
    const p0 = dataset.prompts.find((p) => p.id === expectedDaily[0]!.id)!;
    clockMs = Date.parse(created.previewEndsAtIso);
    const ans0Res = await answerMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches/${created.matchId}/answer`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-shooz-client-id": DEVICE_A,
        },
        body: JSON.stringify({
          promptId: p0.id,
          rawInput: p0.answers[0]!.canonicalName,
        }),
      }),
      { params: Promise.resolve({ matchId: created.matchId }) }
    );
    expect(ans0Res.status).toBe(200);
    assertNoUnseenLeak(await ans0Res.json(), expectedDaily.slice(1), "answer@0");

    const adv1Res = await advanceMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches/${created.matchId}/advance`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-shooz-client-id": DEVICE_A,
        },
        body: JSON.stringify({ fromPromptIndex: 0 }),
      }),
      { params: Promise.resolve({ matchId: created.matchId }) }
    );
    expect(adv1Res.status).toBe(200);
    const adv1 = await adv1Res.json();
    expect(adv1.currentPromptIndex).toBe(1);
    expect(adv1.prompt).toMatchObject({ id: expectedDaily[1]!.id });
    assertNoUnseenLeak(adv1, expectedDaily.slice(2), "advance@1");

    // Idempotent retry returns the same prompt 1
    const adv1RetryRes = await advanceMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches/${created.matchId}/advance`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-shooz-client-id": DEVICE_A,
        },
        body: JSON.stringify({ fromPromptIndex: 0 }),
      }),
      { params: Promise.resolve({ matchId: created.matchId }) }
    );
    expect(adv1RetryRes.status).toBe(200);
    const adv1Retry = await adv1RetryRes.json();
    expect(adv1Retry.prompt).toEqual(adv1.prompt);
    assertNoUnseenLeak(adv1Retry, expectedDaily.slice(2), "advanceRetry@1");

    // 4. resumeMatch at index 1 returns only prompts 0..1
    const resumeRes = await resumeMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches/${created.matchId}/resume`, {
        method: "POST",
        headers: { "x-shooz-client-id": DEVICE_A },
      }),
      { params: Promise.resolve({ matchId: created.matchId }) }
    );
    expect(resumeRes.status).toBe(200);
    const resumed = await resumeRes.json();
    expect(resumed.totalPrompts).toBe(7);
    expect(resumed.prompts.map((p: { id: string }) => p.id)).toEqual([
      expectedDaily[0]!.id,
      expectedDaily[1]!.id,
    ]);
    assertNoUnseenLeak(resumed, expectedDaily.slice(2), "resume@1");

    // 5. Forfeit at index 1 -> prompts 2..6 were never reached and must NEVER be revealed
    const forfeitRes = await completeMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches/${created.matchId}/complete`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-shooz-client-id": DEVICE_A,
        },
        body: JSON.stringify({ forfeit: true }),
      }),
      { params: Promise.resolve({ matchId: created.matchId }) }
    );
    expect(forfeitRes.status).toBe(200);
    const forfeited = await forfeitRes.json();
    assertNoUnseenLeak(forfeited, expectedDaily.slice(2), "completeForfeit");
    expect(forfeited.summary.results).toHaveLength(7);
    expect(forfeited.summary.results[0].promptId).toBe(expectedDaily[0]!.id);
    expect(forfeited.summary.results[1].promptId).toBe(expectedDaily[1]!.id);
    for (let i = 2; i < 7; i += 1) {
      expect(forfeited.summary.results[i].promptId).toBe(`unseen-${i}`);
    }

    // 6. Post-forfeit GET match, listRecentMatches, daily-status, and 409 DAILY_ALREADY_PLAYED never leak 2..6
    const getDoneRes = await getMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches/${created.matchId}`, {
        headers: { "x-shooz-client-id": DEVICE_A },
      }),
      { params: Promise.resolve({ matchId: created.matchId }) }
    );
    const getDone = await getDoneRes.json();
    expect(getDone.prompts.map((p: { id: string }) => p.id)).toEqual([
      expectedDaily[0]!.id,
      expectedDaily[1]!.id,
    ]);
    assertNoUnseenLeak(getDone, expectedDaily.slice(2), "getMatchAfterForfeit");

    const listRes = await listMatchesRoute(
      new NextRequest(`${ORIGIN}/api/matches`, {
        headers: { "x-shooz-client-id": DEVICE_A },
      })
    );
    assertNoUnseenLeak(await listRes.json(), expectedDaily.slice(2), "listRecentMatches");

    const statusRes = await getDailyStatusRoute(
      new NextRequest(`${ORIGIN}/api/matches/daily-status`, {
        headers: { "x-shooz-client-id": DEVICE_A },
      })
    );
    assertNoUnseenLeak(await statusRes.json(), expectedDaily.slice(2), "dailyStatus");

    const alreadyPlayedRes = await createMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-shooz-client-id": DEVICE_A,
        },
        body: JSON.stringify({ mode: "daily", clientDailyDateUtc: "2026-12-29" }),
      })
    );
    expect(alreadyPlayedRes.status).toBe(409);
    assertNoUnseenLeak(
      await alreadyPlayedRes.json(),
      expectedDaily.slice(2),
      "DAILY_ALREADY_PLAYED"
    );

    // 7. reportMissingAnswer works for shown prompts (0 and 1), rejects unseen prompts (2..6)
    const shownReport = await createReportRoute(
      new NextRequest(`${ORIGIN}/api/reports`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-shooz-client-id": DEVICE_A,
        },
        body: JSON.stringify({
          matchId: created.matchId,
          promptId: expectedDaily[1]!.id,
          answer: "Missing Player",
          note: "Shown prompt",
        }),
      })
    );
    expect(shownReport.status).toBe(201);

    const unseenReport = await createReportRoute(
      new NextRequest(`${ORIGIN}/api/reports`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-shooz-client-id": DEVICE_A,
        },
        body: JSON.stringify({
          matchId: created.matchId,
          promptId: expectedDaily[2]!.id,
          answer: "Probe",
          note: "",
        }),
      })
    );
    expect(unseenReport.status).toBe(400);
    expect(await unseenReport.json()).toMatchObject({
      error: { code: "PROMPT_MISMATCH" },
    });
  });

  it("keeps Casual sending all 7 prompts at once while also returning prompt on advance", async () => {
    const dataset = loadCuratedDataset();
    let clockMs = Date.parse("2026-12-29T10:00:00.000Z");
    const service = createServerTriviaService({
      dataset,
      store: createLocalServerStore({ persistFilePath: null }),
      now: () => clockMs,
    });
    const created = await service.createMatch({ mode: "casual", clientId: DEVICE_A });
    expect(created.prompts).toHaveLength(7);
    expect(created.totalPrompts).toBe(7);

    clockMs = Date.parse(created.previewEndsAtIso);
    await service.evaluateAnswer(
      created.matchId,
      { promptId: created.prompts[0]!.id, rawInput: "no match" },
      DEVICE_A
    );
    const advanced = await service.advancePrompt(created.matchId, DEVICE_A, {
      fromPromptIndex: 0,
    });
    expect(advanced.prompt).toEqual(created.prompts[1]);
  });

  it("enforces the exact 1,500 ms vs 1,501 ms server latency tolerance boundary", async () => {
    const dataset = loadCuratedDataset();
    let clockMs = Date.parse("2026-12-29T10:00:00.000Z");
    const service = createServerTriviaService({
      dataset,
      store: createLocalServerStore({ persistFilePath: null }),
      now: () => clockMs,
    });
    const match = await service.createMatch({
      mode: "daily",
      clientId: DEVICE_A,
      clientDailyDateUtc: "2026-12-29",
    });
    const p0 = dataset.prompts.find((p) => p.id === match.prompts[0]!.id)!;
    // Exactly +1,500 ms after deadline -> counts!
    clockMs = Date.parse(match.answerDeadlineIso) + MATCH_CONFIG.serverLatencyToleranceMs;
    const onTime = await service.evaluateAnswer(
      match.matchId,
      { promptId: p0.id, rawInput: p0.answers[0]!.canonicalName },
      DEVICE_A
    );
    expect(onTime.isCorrect).toBe(true);
    expect(onTime.timedOut).toBe(false);

    // Advance to prompt 1: +1,501 ms after deadline -> forced miss!
    const adv = await service.advancePrompt(match.matchId, DEVICE_A, {
      fromPromptIndex: 0,
    });
    const p1 = dataset.prompts.find((p) => p.id === adv.prompt.id)!;
    clockMs = Date.parse(adv.answerDeadlineIso) + MATCH_CONFIG.serverLatencyToleranceMs + 1;
    const tooLate = await service.evaluateAnswer(
      match.matchId,
      { promptId: p1.id, rawInput: p1.answers[0]!.canonicalName },
      DEVICE_A
    );
    expect(tooLate.isCorrect).toBe(false);
    expect(tooLate.timedOut).toBe(true);
    expect(tooLate.basePoints).toBe(0);
  });

  it("without DATABASE_URL, Daily and Casual work while Ranked says accounts_off and refuses start", async () => {
    vi.stubEnv("DATABASE_URL", "");
    vi.stubEnv("BETTER_AUTH_SECRET", "");
    vi.stubEnv("BETTER_AUTH_URL", "");
    vi.stubEnv("GOOGLE_CLIENT_ID", "");
    vi.stubEnv("GOOGLE_CLIENT_SECRET", "");
    resetAuthForTesting();
    await closeDb();

    const { GET: getRankedRoute } = await import("@/app/api/ranked/route");
    const service = createServerTriviaService({
      dataset: loadCuratedDataset(),
      store: createLocalServerStore({ persistFilePath: null }),
    });
    setServerTriviaServiceForTesting(service);

    const rankedStatusRes = await getRankedRoute(
      new NextRequest(`${ORIGIN}/api/ranked`, {
        headers: { "x-shooz-client-id": DEVICE_A },
      })
    );
    expect(rankedStatusRes.status).toBe(200);
    expect(await rankedStatusRes.json()).toEqual({
      open: false,
      reason: "accounts_off",
    });

    // Guest start Ranked -> 403 RANKED_ACCOUNT_NEEDED
    const rankedStartRes = await createMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-shooz-client-id": DEVICE_A,
        },
        body: JSON.stringify({ mode: "ranked" }),
      })
    );
    expect(rankedStartRes.status).toBe(403);
    expect(await rankedStartRes.json()).toMatchObject({
      error: { code: "RANKED_ACCOUNT_NEEDED" },
    });

    // Direct service call without account -> 403 RANKED_ACCOUNT_NEEDED
    await expect(
      service.createMatch({ mode: "ranked", clientId: DEVICE_A })
    ).rejects.toMatchObject({ statusCode: 403, code: "RANKED_ACCOUNT_NEEDED" });

    // Even as an account caller against the local store -> 503 RANKED_UNAVAILABLE
    await expect(
      service.createMatch({
        mode: "ranked",
        clientId: randomUUID(),
        callerKind: "account",
      })
    ).rejects.toMatchObject({ statusCode: 503, code: "RANKED_UNAVAILABLE" });

    // Daily and Casual still work cleanly
    const casualRes = await createMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-shooz-client-id": DEVICE_A,
        },
        body: JSON.stringify({ mode: "casual" }),
      })
    );
    expect(casualRes.status).toBe(201);

    const dailyRes = await createMatchRoute(
      new NextRequest(`${ORIGIN}/api/matches`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-shooz-client-id": DEVICE_A,
        },
        body: JSON.stringify({ mode: "daily" }),
      })
    );
    expect(dailyRes.status).toBe(201);
  });
});
