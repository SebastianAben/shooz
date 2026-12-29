# PB13 Spec: Weekly Reset, Archive and Rewards

> **Status:** built on 29 Dec 2026 with the rules the owner approved that day; the owner has not seen the message yet. Not tested: Safari and real phones.
> **Sources:** PRD §5.3, §6.1, §9 (`F06`), §11; `docs/pb11-ranked-spec.md`; `docs/pb12-leaderboards-spec.md`; `docs/pb08-gacha-spec.md` §6.

## 1. Rules (approved)

- A week runs from Monday 00:00 UTC. It is closed on Monday at 02:00 UTC, when the last match that started in it must have ended.
- Reward per division, for players with **5 or more** finished matches in that week. A match without a single answer does not count for this, as a Daily without an answer gives no coins; otherwise starting and quitting five times would earn a ticket. The division is the one after the player's last match of that week.

| Sunday League | Amateur | Semi-Pro | Pro | World Class | Shooz Legend |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1 ticket | 2 | 3 | 5 | 7 | 10 |

- Each such week also gives a **badge** of that division, kept on the profile with how often it was won. The place of the week is archived.
- Rating and division do not change at the reset (PB11 D3).

## 2. How it runs

- **The job** first closes overdue Ranked matches, then closes every ended week that is still open, oldest first. If the server was off for three weeks, it closes three weeks.
- **It runs** inside the game server every few minutes, and by hand with `pnpm ranked:close-weeks`. A database lock lets only one of them work at a time.
- **Never twice:** `ranked_week_results` has one row per player and week. Row, badge and tickets are written in one transaction, in small groups, so a crash in the middle continues where it stopped.
- **Tickets go straight into the wallet.** The player does not have to claim them; the message only tells him.
- **The message:** the next time the player opens the lobby, one sheet: place, weekly score, division badge, tickets. Once it is read in one browser, it does not come again in another. Two that are open at the same moment may both show it; the tickets are paid once in any case. After several weeks away, the last week is shown and the tickets of all of them are added up.
- Deleting an account removes its results. The places of the others stay as they were.

## 3. Is the reward too large?

A ticket is worth 100 coins. Checked with the model of `scripts/gacha-economy/simulate.mjs` (4,000 players per type, tickets added every seventh day):

| Player type of PB08 | Tickets per week | All 14 skins, half of the players, before | with the reward |
| --- | ---: | ---: | ---: |
| light | 1 | day 100 | day 84 |
| regular | 2 | day 41 | day 36 |
| heavy | 5 | day 14 | day 13 |
| light / regular / heavy, one or two divisions higher | 2 / 5 / 10 | 100 / 41 / 14 | 75 / 31 / 12 |

The first Legendary comes at most two days sooner. A collection still takes weeks, and players who play little gain the most, so the rewards stay as approved. The player types are assumptions.

## 3a. As built (29 Dec 2026)

- `src/server/ranked/closeWeeks.ts` closes and pays; `weekJob.ts` runs it 15 seconds after the server starts and every five minutes, started by `src/instrumentation.ts`. Nothing runs without `DATABASE_URL`.
- Tables: `ranked_closed_weeks`, and `ranked_week_results` with place, division, tickets, and when it was paid and seen. Migration `0006`.
- A week waits for every open match of that week or an older one, however long the server was off. Only a damaged match is given up, a day after its time.
- A reward is only shown after its tickets are in the wallet.
- `GET /api/ranked` carries the news, `POST /api/ranked/seen` marks it as read.

## 4. Done when

- Closing a week twice, from two processes, or with a crash in between gives every player exactly one result and one payment.
- A match from Sunday 23:59 UTC that ends on Monday counts for the old week and its reward.
- 4 matches give nothing, 5 give the reward.
- After the reset the weekly board starts empty, and rating and division are the same.
- The message does not come back after it was read, in any tab or browser.
