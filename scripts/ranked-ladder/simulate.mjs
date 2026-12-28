/**
 * PB11 model of the Ranked rating and the weekly score. Uses the game's own rating rules and a fixed seed.
 *
 *   node --experimental-strip-types scripts/ranked-ladder/simulate.mjs
 *
 * The player types are assumptions: an average score per match, spread over the goal tiers like the
 * editorial pick counts of the question bank. Replace them when real Ranked scores exist.
 */
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

const root = new URL("../../", import.meta.url);
// The game's files import "@/..." and leave out ".ts".
registerHooks({
  resolve(name, context, next) {
    const url = name.startsWith("@/") ? new URL(`src/${name.slice(2)}`, root) : name.startsWith(".") ? new URL(name, context.parentURL) : null;
    if (url && existsSync(fileURLToPath(url) + ".ts")) return next(`${url.href}.ts`, context);
    return next(name, context);
  },
});
const { getNextDivision, getNextRating, computeWeeklyScore } = await import("../../src/engine/ranked/ladder.ts");
const { RANKED_DIVISIONS } = await import("../../src/contracts/leaderboard.ts");
const { RANKED_RULES } = await import("../../src/contracts/ranked.ts");

const SEED = 20261229;
const TIERS = ["tap_in", "inside_box", "outside_box", "screamer", "half_field"];
const POINTS = [10, 25, 50, 75, 100];

let state = SEED;
function random() {
  state = (state + 0x6d2b79f5) | 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

const { prompts } = JSON.parse(readFileSync(new URL("src/data/trivia/prompts.json", root), "utf8"));
const share = TIERS.map((tier) =>
  prompts.reduce((sum, { answers }) => {
    const all = answers.reduce((n, a) => n + a.seedPickCount, 0);
    return sum + answers.filter((a) => a.rarityTier === tier).reduce((n, a) => n + a.seedPickCount, 0) / all;
  }, 0) / prompts.length
);

/** A player who averages `mean`: better players miss less and find rarer answers. */
function makePlayer(mean) {
  const right = Math.min(0.97, 0.45 + mean / 900);
  const tiersFor = (tilt) => {
    const weights = share.map((s, i) => s * Math.exp(tilt * i));
    const sum = weights.reduce((a, b) => a + b);
    return weights.map((w) => w / sum);
  };
  let low = -4;
  let high = 6;
  for (let i = 0; i < 60; i += 1) {
    const middle = (low + high) / 2;
    const average = 7 * right * tiersFor(middle).reduce((sum, p, k) => sum + p * POINTS[k], 0);
    if (average < mean) low = middle;
    else high = middle;
  }
  return { right, tiers: tiersFor(low) };
}

function playMatch({ right, tiers }) {
  let score = 0;
  for (let i = 0; i < 7; i += 1) {
    if (random() >= right) continue;
    let rest = random();
    let k = 0;
    while (k < 4 && (rest -= tiers[k]) > 0) k += 1;
    score += POINTS[k];
  }
  return score;
}

// Known case: a player who always scores 400 comes to rest at 2,000 and never passes it.
let known = 0;
for (let i = 0; i < 200; i += 1) known = getNextRating(known, 400);
if (known > 2000 || known < 1990) throw new Error(`The rating rule moved: ${known}`);

const CAREERS = 1500;
const MATCHES = 100;
const labelOf = (id) => RANKED_DIVISIONS.find((d) => d.id === id).label;
console.log(`rules ${JSON.stringify(RANKED_RULES)}  seed ${SEED}`);
console.table([90, 190, 250, 315, 385, 470].map((mean) => {
  const player = makePlayer(mean);
  const home = getNextDivision("sunday_league", mean * RANKED_RULES.ratingPerPoint);
  const reached = [];
  let settled = 0, atHome = 0, changes = 0;
  for (let career = 0; career < CAREERS; career += 1) {
    let rating = 0, division = "sunday_league", first = null;
    for (let match = 1; match <= MATCHES; match += 1) {
      rating = getNextRating(rating, playMatch(player));
      const next = getNextDivision(division, rating);
      if (next === home) first ??= match;
      if (match > 40) {
        settled += 1;
        if (next !== division) changes += 1;
        if (next === home) atHome += 1;
      }
      division = next;
    }
    reached.push(first ?? MATCHES + 1);
  }
  reached.sort((a, b) => a - b);
  return {
    "average score": mean, division: labelOf(home),
    "matches to get there, half / 90%": `${reached[CAREERS / 2]} / ${reached[CAREERS * 0.9]}`,
    "time there": `${Math.round((100 * atHome) / settled)}%`,
    "changes per 10": ((10 * changes) / settled).toFixed(1),
  };
}));

const week = (player, matches) => computeWeeklyScore(Array.from({ length: matches }, () => playMatch(player))).weeklyScore;
const better = makePlayer(300);
const weaker = makePlayer(250);
console.table([[15, 15], [10, 15], [5, 15], [15, 30], [15, 100]].map(([a, b]) => {
  let wins = 0;
  for (let i = 0; i < 20_000; i += 1) {
    const x = week(better, a), y = week(weaker, b);
    wins += x > y ? 1 : x === y ? 0.5 : 0;
  }
  return { "300 player plays": a, "250 player plays": b, "the better one wins": `${Math.round(wins / 200)}%` };
}));
