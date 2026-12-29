import { describe, expect, it } from "vitest";
import { findAnswer } from "@/engine/match/findAnswer";
import { isLabelInContext } from "@/engine/match/aliasContext";
import { normalizeFootballText, rankAutocompleteSuggestions } from "@/engine/match/normalize";
import {
  createServerTriviaService,
  loadCuratedDataset,
  toPublicTriviaPrompt,
} from "@/server/trivia";
import { createMemoryRankedTriviaStore } from "../helpers/memoryRankedStore";

const ACCOUNT_PLAYER_ID = "14f8422c-53e9-4734-9b39-033bd511f232";

const dataset = loadCuratedDataset();

function promptFor(id: string) {
  const prompt = dataset.prompts.find((row) => row.id === `prompt-${id}`);
  if (!prompt) throw new Error(`Missing prompt ${id}`);
  return prompt;
}

function suggestions(id: string, query: string) {
  const prompt = toPublicTriviaPrompt(promptFor(id));
  return rankAutocompleteSuggestions(query, dataset.entities, {
    category: prompt.answerEntityType,
    context: prompt.context,
  });
}

describe("contextual aliases", () => {
  const women = "2023-womens-world-cup-round-of-16";
  const modern = "2014-world-cup-quarter-finals";

  it.each([
    [women, "USMNT", false],
    [women, "Three Lions", false],
    [women, "United States", true],
    [women, "La Roja", true],
    [modern, "WEST-GERMANY", false],
    [modern, "Deutschland", true],
    ["wc-winners", "West Germany", true],
    ["afcon-2023-round-of-16", "Zaire", false],
    ["afcon-winners", "Zaire", true],
    ["wc-1998-stadiums", "Stade Bollaert-Delelis", false],
    ["euro-2016-stadiums", "Stade Bollaert-Delelis", true],
    ["libertadores-2019-round-of-16", "Atlético Paranaense", false],
    ["copa-do-brasil-winners-1989-2024", "Atlético Paranaense", true],
    ["emperors-cup-winners-1980-2024", "Mitsubishi Heavy Industries", true],
    ["brazil-2002-final-xi", "Ronaldo", true],
    ["portugal-euro-2016-final-xi", "RONALDO", true],
    ["brazil-2002-final-xi", "Cristiano Ronaldo", false],
    // Parts of a name (src/engine/match/shortNames.ts).
    ["england-2020-euro-final-xi", "Kane", true],
    ["england-2020-euro-final-xi", "Harry", false],
    ["england-2020-euro-final-xi", "Saka", false],
    ["germany-2014-final-xi", "Müller", true],
    ["uefa-champions-league-2008-09-qf-coaches", "ferguson", true],
    ["mls-cup-winners-1996-2024", "Seattle", true],
    ["caf-champions-league-winners-1997-2024", "Wydad", true],
    ["ucl-2014-15-round-of-16", "Real", false],
    ["premier-league-2008-09-top-ten", "Manchester", false],
    ["wc-2022-stadiums", "Lusail", true],
    ["wc-2022-stadiums", "Stadium", false],
  ] as const)("Ranked evaluates %s / %s as %s", async (id, rawInput, isCorrect) => {
    const prompt = promptFor(id);
    let now = Date.parse("2026-12-19T12:00:00Z");
    const service = createServerTriviaService({
      dataset: { ...dataset, prompts: [prompt] },
      store: createMemoryRankedTriviaStore({ persistFilePath: null }),
      now: () => now,
    });
    const match = await service.createMatch({
      mode: "ranked",
      clientId: ACCOUNT_PLAYER_ID,
      callerKind: "account",
    });
    now = Date.parse(match.previewEndsAtIso);
    const result = await service.evaluateAnswer(
      match.matchId,
      { promptId: prompt.id, rawInput },
      ACCOUNT_PLAYER_ID
    );
    expect(result.timedOut).toBe(false);
    expect(result.isCorrect).toBe(isCorrect);
    if (!isCorrect) expect(result.totalPoints).toBe(0);
  });

  it("applies public context before prefix, exact and fuzzy matching, even for distractors", () => {
    expect(suggestions(women, "three li")).toEqual([]);
    expect(suggestions(women, "USMNT")).toEqual([]);
    expect(suggestions(women, "socceroo")).toEqual([]);
    expect(suggestions(women, "All Whites")).toEqual([]);
    expect(suggestions(modern, "West Germany")).toEqual([]);
    expect(suggestions(modern, "Czechoslovakia")).toEqual([]);
    expect(suggestions("libertadores-2019-round-of-16", "Atletico Paranaense")).toEqual([]);
    expect(suggestions("wc-winners", "West Germ")[0]?.matchedAlias).toBe("West Germany");
    // Canada is outside this answer set. Autocomplete must still offer it.
    expect(suggestions(women, "Canada")[0]?.entity.canonicalName).toBe("Canada");
    expect(suggestions("qatar22-last16", "USMNT")[0]?.matchedAlias).toBe("USMNT");
  });

  it("keeps every server-approved alias in scope across the complete bank", () => {
    for (const prompt of dataset.prompts) {
      const { context, answerEntityType } = toPublicTriviaPrompt(prompt);
      for (const answer of prompt.answers) {
        for (const alias of answer.aliases) {
          expect(
            isLabelInContext(answerEntityType!, normalizeFootballText(alias), context!),
            `${prompt.id} / ${alias}`
          ).toBe(true);
        }
      }
    }
  });

  it("strips nested private metadata even when a server record has extra fields", () => {
    const prompt = promptFor(women);
    const context = { ...prompt.context!, answers: prompt.answers };
    expect(toPublicTriviaPrompt({ ...prompt, context }).context).toEqual({
      gender: "women", eraFrom: 2023, eraTo: 2023,
    });
  });

  it("publishes only gender and dates, independent of the answer rows", () => {
    for (const prompt of dataset.prompts) {
      const view = toPublicTriviaPrompt(prompt);
      expect(view).toEqual(toPublicTriviaPrompt({ ...prompt, answers: [] }));
      expect(view.context, prompt.id).toEqual({
        gender: /\bwomen\b/i.test(prompt.questionText) ? "women" : "men",
        eraFrom: expect.any(Number),
        eraTo: expect.any(Number),
      });
      expect(view.context!.eraFrom).toBeLessThanOrEqual(view.context!.eraTo);
      expect(JSON.stringify(view)).not.toMatch(/"(answers|aliases|rarityTier|pickCount|canonicalName)":/);
    }
  });

  it("counts the shared name Ronaldo for the player who answers, and never tells which one it is", () => {
    for (const prompt of dataset.prompts) {
      const owners = prompt.answers.filter((answer) => ["Cristiano Ronaldo", "Ronaldo Nazário"].includes(answer.canonicalName));
      const found = findAnswer(prompt.answers, normalizeFootballText("Ronaldo"));
      if (owners.length === 0) expect(found, prompt.id).toBeUndefined();
      else expect(found!.basePoints, prompt.id).toBe(Math.min(...owners.map((answer) => answer.basePoints)));
    }
    const names = suggestions("brazil-2002-final-xi", "Ronaldo").map((row) => row.entity.canonicalName);
    expect(names).toEqual(expect.arrayContaining(["Cristiano Ronaldo", "Ronaldo Nazário"]));
  });
});
