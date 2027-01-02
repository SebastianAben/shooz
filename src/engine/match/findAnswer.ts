import { normalizeFootballText } from "./normalize";

/**
 * Names that two famous players both go by. They stay out of the alias lists, where every name has
 * one owner, and the suggestions show both players. Locked in alone, the name counts for the one
 * who answers the question.
 */
const SHARED_NAMES: Readonly<Record<string, readonly string[]>> = {
  ronaldo: ["Cristiano Ronaldo", "Ronaldo Nazário"].map(normalizeFootballText),
  jorginho: ["Jorginho", "Jorginho (Brazil)"].map(normalizeFootballText),
  "artur jorge": ["Artur Jorge (1946)", "Artur Jorge (1972)"].map(normalizeFootballText),
};

interface MatchableAnswer {
  readonly canonicalName: string;
  readonly aliases: readonly string[];
  readonly basePoints: number;
}

export function findAnswer<T extends MatchableAnswer>(
  answers: readonly T[],
  normalizedInput: string
): T | undefined {
  const exact = answers.find((answer) =>
    [answer.canonicalName, ...answer.aliases].some((name) => normalizeFootballText(name) === normalizedInput)
  );
  if (exact || !Object.hasOwn(SHARED_NAMES, normalizedInput)) return exact;
  // When both players answer the question, the easier one counts.
  return answers
    .filter((answer) => SHARED_NAMES[normalizedInput]!.includes(normalizeFootballText(answer.canonicalName)))
    .sort((a, b) => a.basePoints - b.basePoints)[0];
}
