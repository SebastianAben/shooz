/**
 * PB15 Christmas banner model: what a player ends the season with. No dependencies, fixed seeds, writes nothing.
 *
 *   node scripts/gacha-economy/christmas.mjs
 *
 * Prices, coins, shards, promises and players come from config.json (PB08). The players are assumptions.
 */
import { readFileSync } from "node:fs";

const { proposed: p } = JSON.parse(readFileSync(new URL("config.json", import.meta.url), "utf8"));
const RARITIES = ["C", "R", "SR", "SSR", "UR"];
const RANK = Object.fromEntries(RARITIES.map((r, i) => [r, i]));
const XMAS = { R: ["snow_heron"], SR: ["jingle_imp"], SSR: ["santa_bear"], UR: ["snow_keeper"] };
const FESTIVE = Object.values(XMAS).flat();
const TICKETS = { light: 1, regular: 2, heavy: 5 };
const TRIALS = 20_000;

/** `pick(rarity, rand)`: the skin of a pull whose rarity is known. */
const only = (map) => (r, rand) => map[r][Math.floor(rand() * map[r].length)];
const share = (part) => (r, rand) => {
  const own = XMAS[r];
  return own && rand() < part ? own[0] : p.pool[r][Math.floor(rand() * p.pool[r].length)];
};
const BANNERS = {
  "A: Rare and better are always festive": { pick: only({ C: p.pool.C, ...XMAS }) },
  "B: all 18 skins, half of Rare+ festive": { pick: share(0.5) },
  "C: all 18 skins, same chance each": {
    pick: only(Object.fromEntries(RARITIES.map((r) => [r, [...p.pool[r], ...(XMAS[r] ?? [])]]))),
  },
  "D: as the PRD table reads, all four Mythic": {
    pick: (r, rand) => (r === "UR" ? FESTIVE[Math.floor(rand() * 4)] : p.pool[r][Math.floor(rand() * p.pool[r].length)]),
    price: Object.fromEntries(FESTIVE.map((id) => [id, p.shop.UR])),
  },
};

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function roll(rand, pity) {
  let x = rand(), rarity = "UR";
  for (const r of RARITIES) {
    if (x < p.rates[r]) { rarity = r; break; }
    x -= p.rates[r];
  }
  if (pity.legendary + 1 >= p.legendaryPity && RANK[rarity] < RANK.SSR) rarity = "SSR";
  else if (pity.epic + 1 >= p.epicPity && RANK[rarity] < RANK.SR) rarity = "SR";
  pity.epic = RANK[rarity] >= RANK.SR ? 0 : pity.epic + 1;
  pity.legendary = RANK[rarity] >= RANK.SSR ? 0 : pity.legendary + 1;
  return rarity;
}

const PRICE = Object.fromEntries(Object.entries(XMAS).map(([r, [id]]) => [id, p.shop[r]]));

function season(rand, banner, player, { days, gift, weekly, mythicAfter }) {
  const owned = new Set([p.starter]), pity = { epic: 0, legendary: 0 };
  const price = banner.price ?? PRICE;
  let coins = p.startCoins, tickets = p.startTickets + gift, shards = 0, pulls = 0;
  const missing = () => FESTIVE.filter((id) => !owned.has(id));
  const pull = () => {
    pulls += 1;
    const rarity = roll(rand, pity);
    const id = mythicAfter && pulls >= mythicAfter && !owned.has("snow_keeper") ? "snow_keeper" : banner.pick(rarity, rand);
    if (owned.has(id)) shards += p.shards[rarity];
    else owned.add(id);
    // Saves for the dearest one still missing.
    const target = missing().sort((a, b) => price[b] - price[a])[0];
    if (target && shards >= price[target]) { shards -= price[target]; owned.add(target); }
  };
  for (let day = 1; day <= days; day += 1) {
    if (day === 1 || rand() < player.daysPerWeek / 7) {
      const match = () => p.matchBase + Math.floor(Math.max(0, Math.min(700, player.score * (0.5 + rand()))) / p.pointsPerCoin);
      coins += match() + p.dailyBonus;
      for (let i = 0; i < player.casual; i += 1) coins += match();
    }
    if (day % 7 === 0) tickets += weekly;
    while (missing().length && (tickets > 0 || coins >= p.price)) {
      if (tickets > 0) tickets -= 1; else coins -= p.price;
      pull();
    }
  }
  return { owned, pulls, left: missing().length };
}

function check() {
  // Known case: on banner A the chance of the Mythic in n pulls is 1 - 0.99^n, and 10 pulls always hold an Epic.
  const n = 200_000;
  let mythic = 0, epic = 0;
  for (let i = 0; i < n; i += 1) {
    const rand = rng(77 + i * 7919), pity = { epic: 0, legendary: 0 };
    const got = Array.from({ length: 10 }, () => roll(rand, pity));
    mythic += got.includes("UR");
    epic += got.some((r) => RANK[r] >= RANK.SR);
  }
  if (Math.abs(mythic / n - (1 - 0.99 ** 10)) > 0.002) throw new Error("Mythic chance");
  if (epic !== n) throw new Error("Epic promise");
}

check();
const pct = (x) => `${Math.round(x * 100)}%`;
function table(title, banner, options) {
  console.log(`\n## ${title}`);
  console.table(Object.entries(p.players).map(([who, player]) => {
    const runs = Array.from({ length: TRIALS }, (_, i) =>
      season(rng(p.seed + i * 7919), banner, player, { gift: 0, weekly: TICKETS[who], ...options }));
    const has = (id) => pct(runs.filter((r) => r.owned.has(id)).length / TRIALS);
    return {
      who, pulls: Math.round(runs.reduce((a, r) => a + r.pulls, 0) / TRIALS),
      "Heron R": has("snow_heron"), "Imp SR": has("jingle_imp"), "Santa SSR": has("santa_bear"), "Keeper UR": has("snow_keeper"),
      "none": pct(runs.filter((r) => r.left === 4).length / TRIALS), "all 4": pct(runs.filter((r) => r.left === 0).length / TRIALS),
    };
  }));
}
for (const days of [14, 46]) for (const [name, banner] of Object.entries(BANNERS)) table(`${days} days · ${name}`, banner, { days });
const A = Object.values(BANNERS)[0];
for (const gift of [3, 5, 10]) table(`14 days · A with a present of ${gift} tickets`, A, { days: 14, gift });
for (const mythicAfter of [40, 60, 80]) for (const days of [14, 46]) table(`${days} days · A, 5 tickets, Mythic at pull ${mythicAfter} at the latest`, A, { days, gift: 5, mythicAfter });
