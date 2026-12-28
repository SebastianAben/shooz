import { randomInt } from "node:crypto";
import { DISPLAY_NAME_PATTERN } from "@/contracts/account";
import { TriviaServiceError } from "@/server/wallet/serviceError";

export { DISPLAY_NAME_PATTERN };
export const DISPLAY_NAME_CHANGE_COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Words matched only as whole normalized names or underscore-separated tokens
 * (so harmless words like Arsenal, Scunthorpe, Modric, Pantai, Kasus stay allowed).
 */
const EXACT_OR_TOKEN_BLOCKLIST = new Set([
  // Reserved / impersonation
  "admin",
  "administrator",
  "mod",
  "moderator",
  "krillion",
  "footballkrillion",
  "official",
  "system",
  "support",
  "staff",
  "owner",
  "developer",
  "dev",
  "gm",
  "gamemaster",
  "helpdesk",
  "security",
  "root",
  "superuser",
  "bot",
  "guest",
  "anonymous",
  "unknown",
  "deleted",
  "null",
  "undefined",
  "none",
  // English rude words that can appear inside harmless words
  "ass",
  "arse",
  "fock",
  "fuk",
  "fck",
  "tit",
  "tits",
  "cum",
  "cunt",
  "cock",
  "dick",
  "piss",
  "ho",
  "hoe",
  "fag",
  "hell",
  "crap",
  "damn",
  "butt",
  "anus",
  "anal",
  "sex",
  "porn",
  "rape",
  "nazi",
  "hitler",
  "slut",
  "whore",
  "twat",
  "wank",
  "prick",
  "boob",
  "boobs",
  "pussy",
  "dildo",
  "jizz",
  "spic",
  "chink",
  "kike",
  "dyke",
  "retard",
  "suck",
  // Indonesian rude words that can appear inside harmless words
  "asu",
  "taek",
  "tai",
  "toket",
  "pepek",
  "memek",
  "jembut",
  "peler",
  "cuki",
  "cuk",
  "jancok",
  "jancuk",
  "dancok",
  "cok",
  "babi",
  "monyet",
  "setan",
  "bejad",
  "tolol",
  "bego",
  "bodoh",
  "pantek",
  "puki",
  "kimak",
  "lonte",
  "pelacur",
  "jablay",
  "ngentot",
  "entot",
  "ngewe",
  "colmek",
  "coli",
  "sange",
  "bokep",
  "bajingan",
  "bangsat",
  "keparat",
  "brengsek",
  "kampret",
  "anjing",
  "anjir",
  "kontol",
  "goblok",
  "goblog",
  "bencong",
  "banci",
  "pecun",
  "sundal",
  "tetek",
  "nenen",
]);

/**
 * Unambiguous roots refused even inside compound names (e.g. "superfuck", "krillion_fc").
 * Every entry here is checked against common harmless English, Indonesian, and football names.
 */
const SUBSTRING_BLOCKLIST: readonly string[] = [
  // Reserved unambiguous
  "krillion",
  "moderator",
  "administrator",
  "helpdesk",
  "official",
  "superuser",
  "gamemaster",
  // English unambiguous
  "fuck",
  "shit",
  "bitch",
  "asshole",
  "bastard",
  "motherfucker",
  "bullshit",
  "dickhead",
  "cocksucker",
  "nigger",
  "nigga",
  "faggot",
  "whore",
  "wanker",
  "blowjob",
  "handjob",
  "jackoff",
  "hitler",
  "retard",
  // Indonesian unambiguous
  "anjing",
  "anjng",
  "bangsat",
  "bngsat",
  "bajingan",
  "kontol",
  "kntol",
  "memek",
  "ngentot",
  "jancok",
  "jancuk",
  "dancok",
  "goblok",
  "goblog",
  "keparat",
  "brengsek",
  "kampret",
  "lonte",
  "pelacur",
  "bokep",
  "jembut",
  "pantek",
  "pukimak",
  "colmek",
  "ngewe",
];

/** Real names and places that contain one of the roots above. */
const HARMLESS_WORDS = /nanjing|yoshito|toshito|ishita/g;

const FOOTBALL_WORDS: readonly string[] = [
  "Striker",
  "Keeper",
  "Volley",
  "Trivela",
  "Panenka",
  "Rabona",
  "Nutmeg",
  "Libero",
  "Regista",
  "Winger",
  "Skipper",
  "TopBins",
  "Curver",
  "Chipper",
  "Header",
  "Overlap",
  "Playmaker",
  "Backheel",
  "Finisher",
  "Dribbler",
  "Matchday",
  "Floodlit",
  "Pitchside",
  "Midfield",
];

function decodeLeetspeak(input: string, oneAs: "i" | "l"): string {
  return input
    .toLowerCase()
    .replace(/0/g, "o")
    .replace(/1/g, oneAs)
    .replace(/3/g, "e")
    .replace(/4/g, "a")
    .replace(/5/g, "s")
    .replace(/6/g, "g")
    .replace(/7/g, "t")
    .replace(/8/g, "b")
    .replace(/9/g, "g");
}

function squeezeRepeats(input: string, maxRun: 1 | 2): string {
  const re = maxRun === 1 ? /(.)\1+/g : /(.)\1{2,}/g;
  return input.replace(re, maxRun === 1 ? "$1" : "$1$1");
}

function buildVariants(raw: string): readonly string[] {
  const lower = raw.toLowerCase();
  const strippedOuterDigits = lower.replace(/^[0-9]+|[0-9]+$/g, "");
  const bases = new Set<string>([lower]);
  if (strippedOuterDigits.length > 0) {
    bases.add(strippedOuterDigits);
  }

  const variants = new Set<string>();
  for (const base of bases) {
    variants.add(base);
    variants.add(squeezeRepeats(base, 2));
    variants.add(squeezeRepeats(base, 1));
    for (const oneAs of ["i", "l"] as const) {
      const decoded = decodeLeetspeak(base, oneAs);
      variants.add(decoded);
      variants.add(squeezeRepeats(decoded, 2));
      variants.add(squeezeRepeats(decoded, 1));
    }
  }
  return [...variants];
}

function isDisallowedDisplayName(name: string): boolean {
  const tokens = name.split("_").filter((part) => part.length > 0);
  const collapsed = name.replace(/_/g, "");

  for (const token of tokens) {
    for (const variant of buildVariants(token)) {
      if (EXACT_OR_TOKEN_BLOCKLIST.has(variant)) {
        return true;
      }
    }
  }

  for (const variant of buildVariants(collapsed)) {
    if (EXACT_OR_TOKEN_BLOCKLIST.has(variant)) {
      return true;
    }
    const rest = variant.replace(HARMLESS_WORDS, " ");
    for (const root of SUBSTRING_BLOCKLIST) {
      if (rest.includes(root)) {
        return true;
      }
    }
  }

  return false;
}

export function validateDisplayName(raw: unknown): string {
  if (typeof raw !== "string" || !DISPLAY_NAME_PATTERN.test(raw)) {
    throw new TriviaServiceError(
      400,
      "INVALID_DISPLAY_NAME",
      "Display name must be 3 to 16 characters using letters A-Z, digits, or underscore."
    );
  }
  if (isDisallowedDisplayName(raw)) {
    throw new TriviaServiceError(
      400,
      "NAME_NOT_ALLOWED",
      "That display name is not allowed. Please choose another."
    );
  }
  return raw;
}

export function generateSuggestedDisplayName(): string {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const word = FOOTBALL_WORDS[randomInt(0, FOOTBALL_WORDS.length)]!;
    const useUnderscore = word.length <= 10 && randomInt(0, 2) === 1;
    const digits = String(randomInt(100, 10_000));
    const candidate = `${word}${useUnderscore ? "_" : ""}${digits}`.slice(0, 16);
    if (DISPLAY_NAME_PATTERN.test(candidate) && !isDisallowedDisplayName(candidate)) {
      return candidate;
    }
  }
  return `Striker${randomInt(1000, 9999)}`;
}
