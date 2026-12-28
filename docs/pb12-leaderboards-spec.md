# PB12 Spec: Daily, Weekly Ranked and Global Leaderboards

> **Status:** built on 29 Dec 2026 with the rules the owner approved that day; the owner has not seen the screens yet. Not tested: Safari and real phones.
> **Sources:** PRD §6.2, §9 (`F07`), §11 (29 Dec 2026); `docs/pb11-ranked-spec.md`; `docs/pb10-accounts-spec.md` §4 and §6.
> **Not here:** closing the week, archive, badges, tickets (PB13).

## 1. What the code does today

- The Leaderboard page shows invented sample rows from `syntheticFixtures.ts`. No server route exists.
- The Daily result is in `matches` with an index on day and score, but the number of correct answers is only inside the JSON.
- The contract in `leaderboard.ts` sends `playerId` to every browser. For a moved guest that is his old device id, so it must never leave the server.

## 2. Rules (approved)

| Board | Who | Order |
| --- | --- | --- |
| **Daily**, today (UTC) | Accounts with a finished Daily and at least one submitted answer | Score, then more correct answers, then finished first |
| **Weekly Ranked**, this week | Accounts with at least one finished Ranked match of the week | Sum of the best 5 scores, then best single match, then reached first |
| **Global** | Accounts with 10 or more finished Ranked matches | Ranked rating, then reached first |

- Others see only: display name, skin, division, and the numbers of the board. Never the email, player id, device id or time of play.
- A guest sees the boards, but not himself. After "Bring it", today's Daily of the guest counts, because it is the same match.
- The board is public to read, also without an account. Without `DATABASE_URL` it says that rankings need a server.
- Every place is unique: equal players are ordered to the end by a fixed last rule.

**Known limits.** A player can play the Daily as a guest first and then with an account (PB10 §4). Nobody can stop that; it is the reason why the Daily gives no reward for the place.

## 3. Storage and reading

- `matches.correct_count`, set when the match is finished and an answer was submitted; filled for old rows.
- `ranked_weeks`, one row per player and week: weekly score, best match, matches finished, division after the last match of that week, and when the score was reached. It is written in the same transaction as the match, so the board never adds up thousands of matches, and PB13 can close a week from it.
- `ranked_players` also counts finished matches and when the rating was reached.
- Each board has one index in exactly its order. The own place is counted with the same comparison.
- Pages of 25, at most the first 500 places, plus the own place when it is further down.
- Readers without an account share one answer for ten seconds, because the address is public.

`GET /api/leaderboards/{daily|weekly|global}?offset=` returns `rows`, `me`, `totalPlayers`, `resetsAtIso`. The date or week always comes from the server.

## 4. Screen

Three tabs: Daily, Weekly, Global. Rows with place, skin, name and score, on the two Ranked boards also the division; the own row is marked and also shown when it is outside the page. States: loading, empty, error with "Try again", guest ("Sign in to appear here"), fewer than 10 matches for Global ("7 of 10 Ranked matches played"). The sample data and the text "Sample data" go away. The line "Leaderboard ranks are coming later" on Full Time becomes the own place, for Daily and Ranked.

## 5. Done when

- Order and own place are the same as a simple sort in a test with random players and many equal scores, also across pages.
- Two players finishing at the same time, a deleted account and a renamed player never leave a wrong or empty row.
- No answer contains a player id, email or device id; a test scans the JSON.
- With 5,000 players each page is read through the index of its board (a test runs `EXPLAIN`). With 50,000 finished Dailies in a day and many guests among them PostgreSQL may sort the Daily instead, which took about 80 ms per request in the review.
- Phone and desktop checked in Chrome. Safari and real phones stay open.
