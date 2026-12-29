# PB11 Spec: Server-Authoritative Ranked Mode

> **Status:** done, 29 Dec 2026, except the owner's look at the screens. D1 to D9 approved by the owner on 29 Dec 2026, with 15 matches per week instead of the proposed 10. Not tested: Safari and real phones.
> **Sources:** PRD §5.2, §5.3, §6.1, §8, §9 (`F06`); `docs/pb10-accounts-spec.md`; code at `98b14a6`.
> **Not here:** leaderboard pages (PB12), closing the week, badges and tickets (PB13), new questions (PB03a).

## 1. What the code does today

Every row marked *tested* was run on the real service with the real 125 questions, in a temporary test outside the repo.

**Already there.** A player can start Ranked from the lobby now, and these parts need only a guard test:

| Finding | Evidence |
| --- | --- |
| Skins give nothing in Ranked: no points, no extra time, no hint, no upgrade. A perfect match with the Mythic skin gives 700 + 0 | Tested; `pb09CasualBonus.test.ts` |
| The server judges the answer and the clock. An answer 1.500 s late counts, 1.501 s late is a miss | Tested; `serverTriviaService.ts:1741` |

**Missing or open to cheating:**

| # | Finding | Evidence |
| --- | --- | --- |
| G1 | **The browser gets all 7 questions when the match starts.** With the developer tools open, a player can look up questions 2 to 7 in advance | Tested; `toStartPayload` |
| G2 | **There is no limit between two questions.** One hour of waiting after question 1, then a correct answer to question 2: 100 points. Together with G1 the 25 seconds mean little | Tested; `advancePrompt` |
| G3 | **A bad match can be thrown away.** Closing the tab leaves an open match that is deleted after 2 hours. 20 open matches at once were accepted | Tested; `ABANDONED_MATCH_INACTIVITY_MS` |
| G4 | **The browser can influence the questions.** Asking for the Christmas pack gave the same 7 questions in 200 of 200 matches | Tested; `packId` and `theme` in `selectPoolPrompts` |
| G5 | Ranked does not remember earlier questions: 32% of matches repeat at least one from the match before | Tested; the history is only read for Casual |
| G6 | Guests can play Ranked, and the match service also accepts a request without any identity | Tested; `assertMatchAccess` |
| G7 | Rating and divisions are only names in `leaderboard.ts`. Nothing calculates or saves them, and a match has no week | `src/contracts/leaderboard.ts` |
| G8 | After a lost connection only the Daily can be resumed | Tested; `RESUME_NOT_SUPPORTED` |
| G9 | The Daily has G1 and G2 too. That matters once PB12 ranks it | Tested |
| G10 | **The question bank is below its own target.** PB11 depends on PB03a stage 2, at least 200 questions. The bank has 125 | `implementationPhases.md`; `prompts.json` v1.1.4 |

## 2. Decisions (approved 29 Dec 2026)

| # | Question | Decision |
| --- | --- | --- |
| D1 | Who can play | **Signed-in players only.** A guest can make a new identity at any time, which would make a match limit useless. Guests see the card with "Sign in to play Ranked". Without accounts on the server, Ranked is off |
| D2 | Matches per week | **15, from Monday 00:00 UTC.** The best 5 are added up to the weekly score, at most 3,500. Without a limit, playing more beats playing better: §3. 15 matches use 105 different questions, so nothing repeats within a week |
| D3 | How divisions work | **A rating that follows the player's scores**, changed after every match, up or down. It stays when the week resets; only the weekly score starts at 0. Formula and limits: §3 |
| D4 | Leaving a match | **It counts.** Starting uses one of the 15. Quitting gives 0 for the unanswered questions, and the score changes the rating. The game says so before the player confirms |
| D5 | A lost connection | **The player can come back**, as in the Daily, while the clock of the open question keeps running. One Ranked match at a time. Two hours after its start an unfinished match is closed with the points so far, never deleted |
| D6 | Coins | **Keep paying as today:** 20 + points ÷ 10, no skin bonus. If Ranked paid nothing, playing it would cost coins compared with Casual. PRD §5.3 names only Daily and Casual and would get one more word. Tickets stay with PB13 |
| D7 | One question at a time (G1, G2) | **Yes, for Ranked and the Daily.** The next question leaves the server only when the player goes on, so waiting gains nothing. Casual stays as it is |
| D8 | 125 questions instead of 200 (G10) | **Build PB11 now; add at least 75 questions at the same time, before PB12.** Only questions that pass two fact checks by different agents go in. The rules do not depend on the number |
| D9 | Border with PB12 and PB13 | §5 |

**Other ways for D3.** *Up or down once a week* is easy to explain, but a match then changes nothing until Monday. *Elo, as in chess,* needs opponents, and Ranked has none.

## 3. Rating and weekly score

After each match: **new rating = rating + (score × 5 − rating) ÷ 8**, rounded. Everybody starts at 0. The rating moves towards what the player really scores; playing more does not push it above that. Example at rating 1,000: a score of 300 gives +63, a score of 150 gives −31.

| Division | Rating (already in the contract) | Same as an average score of |
| --- | ---: | ---: |
| Sunday League | 0 | 0 |
| Amateur | 800 | 160 |
| Semi-Pro | 1,100 | 220 |
| Pro | 1,400 | 280 |
| World Class | 1,750 | 350 |
| Shooz Legend | 2,100 | 420 |

A player goes up on reaching the limit, and down only at more than 100 below it. This stops jumping back and forth at the border.

**Checked with a simulation** (`scripts/ranked-ladder/simulate.mjs`), seed `20261229`, 1,500 careers of 100 matches per player type. The player types are assumptions, built on the editorial pick counts in the bank; there are no real Ranked scores yet.

| Average score | Division | Matches to get there (half of players / 90%) | Time spent in that division | Division changes per 10 matches |
| ---: | --- | ---: | ---: | ---: |
| 90 | Sunday League | 1 / 1 | 100% | 0.0 |
| 190 | Amateur | 14 / 20 | 85% | 0.4 |
| 250 | Semi-Pro | 15 / 22 | 80% | 0.5 |
| 315 | Pro | 16 / 22 | 86% | 0.4 |
| 385 | World Class | 18 / 24 | 87% | 0.4 |
| 470 | Shooz Legend | 17 / 21 | 100% | 0.0 |

So a player who uses all 15 matches needs one to two weeks to reach the right division. Dividing by 6 is faster (10 to 13 matches) but gives nearly twice as many division changes; 12 needs 21 to 27 matches.

**Why a weekly limit (D2).** How often a player who averages 300 beats one who averages 250, best 5 matches counted:

| Matches played by the 300 player / the 250 player | The better player wins |
| --- | ---: |
| 15 / 15 | 89% |
| 10 / 15 | 71% |
| 5 / 15 | 21% |
| 15 / 30 (no limit) | 65% |
| 15 / 100 (no limit) | 17% |

A player who uses only 5 of the 15 has no bad match to drop, and is at a clear disadvantage. That is the price of counting the best 5.

**To check with real players:** average scores per division, the share of players in each division, and how many use all 15 matches. The limits can then change in one place.

## 4. Rules on the server

- **Start:** needs an account. The limit is counted and the match saved in one transaction with the `players` row locked, so two tabs cannot start a 16th match.
- **Week:** the Monday 00:00 UTC week in which the match started, also when it ends after the reset. Because of D5 the last match of a week can end at 02:00 UTC, so PB13 closes the week after that.
- **Questions:** chosen by the server only. `packId` is ignored, and the theme changes the stadium but not the questions. Today's Daily and the player's Ranked questions of this week are excluded. Of the rest, questions this player has not had in any mode come first, then the ones from longest ago.
- **Leaving early** counts everywhere: matches left, rating, the profile and the recent matches.
- **Parts of a name** count in every mode: "Kane" for Harry Kane, "Wydad" for Wydad Casablanca. A surname several people share counts for the one who answers the question; any other part must be unique in the catalog (`shortNames.ts`).
- **Finish:** score, rating and division are saved in the same transaction as the match, once. Sending the request again changes nothing.
- **Old Ranked matches** stay in the history but do not count for rating or week. They were played with G1 to G6 open.
- **Tables:** `ranked_players` (rating, division, best division; deleted with the player), and on `matches` the week and the rating before and after. One partial unique index allows only one open Ranked match per player. Migration `0004`; `SERVICE_VERSION` 17.

**Known limits.** Nobody can stop a player from searching on a second device within 25 seconds, or from learning answers: Casual is unlimited and shows a rare answer for each question after the match, and Ranked shows it too (PRD §11). More questions make this harder, not impossible. A player can also delete the account, or use a second Google account, and start again with 15 matches.

## 5. Border with PB12 and PB13

| PB11 | PB12 | PB13 |
| --- | --- | --- |
| Rules, clock, matches left, rating, division; the player's own weekly score | All rankings against others, equal scores, which Daily counts | Closing the week, archive, badges, tickets |
| Lobby card, quit warning, Full Time, division on the profile | Leaderboard page; sample data stays until then | Reward screens |

**Screens in PB11.** Lobby card: division, rating, matches left, weekly score, and the versions for guests, an open match and no matches left. Full Time: rating change, and going up or down. Quit warning; today it says "This match won't be saved." Profile: division and best division. Pictures on phone and desktop go to the owner. No goal clip changes.

## 6. Order of work

1. ~~Owner answers D1 to D9.~~ Done, 29 Dec 2026. The owner also allowed building the screens first and looking at the pictures afterwards.
2. Guard tests for what already works; then failing tests for G1 to G6 and G8.
3. One question at a time, for Ranked and the Daily, on the server and in the match screen.
4. Migration `0004`, limit, resume, closing, question choice, rating. `shooz_dev` is backed up first and the owner is told.
5. The simulation goes into `scripts/ranked-ladder/`, using the same rating function as the game.
6. The screens, with pictures for the owner.
7. Full tests with and without PostgreSQL, typecheck, lint, build in the copy, a whole Ranked week in Chrome with a simulated Google, documents.

Steps 2 to 4 are critical engineering and go to Gemini 4 Neon; the screens go to Claude Opus 5.6 (`rules.md` §9). The PM checks everything. Golden values, seeds, clips and sheets in `public/` do not change. The bug search by three agents follows after PB13.

## 6a. As built (29 Dec 2026)

- **Closing:** `closeOverdueRankedMatches` takes each match in its own transaction, so a damaged or locked one never holds up the others. PB13 calls it.
- **Lost connection at the end:** Full Time says that rating and coins follow, and the browser asks again for three minutes. After that, or after a reload, "Resume Ranked" shows the result. The same for quitting.
- **Resume** only ever goes back into the open match. It never starts a new one. The server counts how often a match was taken up again, and refuses a quit from a tab or device that is behind.
- **The clock:** the browser estimates the server's clock from its fastest answers, so a slow answer no longer shows more seconds than the server gives. This helps every mode.
- **Deleted accounts:** coins are only paid to a player who still exists.
- **Reviewed** by three agents (Gemini 4 Neon, GPT-6.3 Astra, Claude Opus 5.6). Their findings are fixed; the tests are in `pb11ReviewPg.test.ts`, `pb11ReviewFlow.test.tsx` and `useRankedStatus.test.tsx`.

## 7. Done when

- No answer of the server contains a question the player has not reached, in Ranked and in the Daily.
- Every skin gives the same Ranked score, time and rating for the same answers.
- An answer up to 1.5 s late counts, a later one is a miss.
- Closing the tab, quitting, two tabs, repeated requests or a crash give no 16th match, no lost match and no rating change counted twice.
- A match started on Sunday 23:59 UTC counts for that week.
- One player cannot start, read or finish another player's Ranked match.
- Without `DATABASE_URL` guests still play Daily and Casual, and Ranked says why it is off.
- Not planned as passed: Safari and real phones, until they are really tested.
