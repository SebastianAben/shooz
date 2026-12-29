import type { PromptCategory, TriviaPromptContext } from "@/contracts/trivia";
import { isLabelInContext } from "./aliasContext";
import { normalizeFootballText } from "./normalize";

/**
 * "Kane" for Harry Kane, "Wydad" for Wydad Casablanca.
 *
 * A surname that several people share counts for the one who answers the question, as "Ronaldo" does
 * (owner's decision, 29 December 2026). A part of any other name counts only when it can mean a
 * single entry of the whole catalog: "Real" and "Manchester" stay wrong.
 */
interface NamedEntity {
  readonly canonicalName: string;
  readonly aliases: readonly string[];
  readonly category: PromptCategory;
}

const PEOPLE: ReadonlySet<PromptCategory> = new Set(["player", "manager"]);
const MIN_LENGTH = { person: 3, other: 4 } as const;

export interface ShortNameIndex {
  /** The full names that `normalizedInput` may stand for. */
  resolve(
    category: PromptCategory,
    normalizedInput: string,
    context: TriviaPromptContext | undefined
  ): readonly string[];
}

export function createShortNameIndex(entities: readonly NamedEntity[]): ShortNameIndex {
  const fullLabels = new Set<string>();
  const parts = new Map<string, { readonly label: string; readonly canonicalName: string }[]>();
  for (const { canonicalName, aliases, category } of entities) {
    const isPerson = PEOPLE.has(category);
    const minLength = isPerson ? MIN_LENGTH.person : MIN_LENGTH.other;
    for (const name of [canonicalName, ...aliases]) {
      const label = normalizeFootballText(name);
      fullLabels.add(`${category}|${label}`);
      const words = label.split(" ");
      for (let i = 1; i < words.length; i += 1) {
        // Of a person only the end of the name: a first name says too little.
        const candidates = isPerson ? [words.slice(i)] : [words.slice(i), words.slice(0, i)];
        for (const candidate of candidates) {
          const part = candidate.join(" ");
          if (part.length < minLength || /^\d+$/.test(part)) continue;
          const key = `${category}|${part}`;
          const known = parts.get(key);
          if (known) known.push({ label, canonicalName });
          else parts.set(key, [{ label, canonicalName }]);
        }
      }
    }
  }

  return {
    resolve(category, normalizedInput, context) {
      const key = `${category}|${normalizedInput}`;
      // The complete name of somebody else is that somebody.
      if (fullLabels.has(key)) return [];
      const names = new Set(
        (parts.get(key) ?? [])
          .filter(({ label }) => !context || isLabelInContext(category, label, context))
          .map(({ canonicalName }) => canonicalName)
      );
      return names.size === 1 || PEOPLE.has(category) ? [...names] : [];
    },
  };
}
