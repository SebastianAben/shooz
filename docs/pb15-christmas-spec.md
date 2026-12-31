# PB15: Christmas limited skins and festive questions

> **Status:** the owner approved D1 to D6 on 30 Dec 2026. Built the same day, committed on 31 Dec 2026. §0 says what was built; the sections after it are the plan the owner approved.

## 0. What was built

- **Skins:** the four of §2. Snow Keeper takes the striker's place.
- **Banner:** Christmas Limited next to All-Star Mix, §3 option A. The server's clock opens and closes it. The page says "Until 15 January" instead of counting days.
- **Shard Shop:** festive skins are sold in the season only. Off season the server answers `OUT_OF_SEASON`.
- **Present:** 5 tickets, once per wallet and season. It is kept as the mark `present:christmas-<year>` in `paidMatchIds`, so there is **no database migration**. A visitor without a saved wallet sees the tickets, and they are saved with the first change.
- **Squad counts:** 14 year-round skins; festive ones are counted apart. Outside the season the Locker Room shows only the festive skins a player owns.
- **Questions:** all 16 passed two audits (`data/trivia-drafts/pb15-X01.json`, `audit-X01.md`). Bank 1.3.0: 220 questions, 1,487 entities. A Casual match in the winter theme gets exactly 2 while enough are left. In the normal theme they are ordinary Casual questions. The questions and answers of Daily and Ranked are the same as before.
- **The topics changed from §4:** 5 snow line-ups (USA 2013; Canada and Mexico 2021; Galatasaray and Juventus 2013), Toyota Cup winners, and 10 Boxing Day questions. The Porto, Peñarol and Costa Rica line-ups were left out as too obscure. The Toyota Cup question has no snow or Christmas in it; it is there because the match was usually played around December.

**Art notes**

- Santa Bear's present now comes up after the "SCREAMER!" sign is gone.
- The hats of Jingle Imp and Snow Keeper were lowered a little, so they pass C1 to C12. Santa Bear's hat goes over the head size limit of C2 by at most 1.3 points; flattening it lost the approved look, so the test records the exception.
- Sheets of older skins are byte for byte the same.

**Checked in Chrome:** the Gacha page, shop, reveal and Locker Room at 320 × 568, 390 × 844 and 1280 × 800; nine clips per skin (three screamers, three half-field goals, three misses) in both themes at phone size.
**Not checked:** Safari, real phones, sign-in over Tailscale.

## 1. What the code did before

- `isSeasonalChristmas` exists on a skin, but nothing reads it.
- All-Star Mix takes every skin in the roster. A new skin would join it, and the Shard Shop, automatically.
- A banner has start and end dates, but the server only reads `isActive`. There is no Christmas banner, and the Gacha page shows one banner.
- The 8 questions tagged `christmas` are ordinary ones (World Cup winners, Ballon d'Or and so on). In the winter theme, 3 of the 7 Casual slots are reserved for them, so they come back often.
- Ranked already ignores the theme and the pack sent by the browser, and tests cover it.
- The game is not public yet (PB16). This season is mostly for the owner and testers; the work is used again next December.

## 2. The four skins

| Skin | Name in the PRD | Rarity | Number | Base | Celebration |
| --- | --- | --- | --- | --- | --- |
| **Snow Heron** | Winter Liver Bird | Rare | 26, Boxing Day | Head in the style of Red Heron, human body. Bobble hat, scarf, teal shirt | **Snow Angel**: falls on his back and flaps |
| **Jingle Imp** | Festive Red Devil | Epic | 24, Christmas Eve | Head of Crimson Imp, human body. Elf hat with a bell, candy cane shirt | **Candy Cane Strut**: walks with a big candy cane |
| **Santa Bear** | Santa Bear | Legendary | 25, Christmas | Head and stout body of the Bear. Santa hat, beard, belt | **Ho Ho Ho**: laughs with his hands on his belly, then lifts a present |
| **Snow Keeper** | Snowman Goalkeeper | Mythic | 1 | New snowman head, human body. Top hat, carrot, scarf, long sleeves, keeper gloves | **Head Save**: his head falls off, he catches it and puts it back |

- "Red Devil" and "Liver Bird" point at club trademarks, so the names follow Crimson Imp and Red Heron.
- Names and numbers fit the 12 characters of the Locker Room sign.
- Casual bonuses are the ones every skin of that rarity has. Ranked and Daily give nothing. No new power.
- The celebration plays after goals #10 to #14, as for the other skins.
- The Imp's number sits on a plain red patch; on the stripes it could not be read.

**Pictures** in `docs/pb15-proof/`, for `heron`, `imp`, `santa` and `keeper`:

| File | Shows |
| --- | --- |
| `*-close.png` | Locker Room, back, celebration, enlarged from the phone size |
| `*-phone.png` | The same three on a 390 × 844 screen |
| `*-desktop.png` | Locker Room and celebration at 1280 × 800 |
| `*-celebration.gif` | The celebration, about 7 frames a second; smoother in the game |

### Snow Keeper: a keeper who scores

In every clip the player is the striker. The rival keeper is somebody else.

**Proposal:** Snow Keeper takes the striker's place like any other skin. His story is the keeper who came up for the last corner and scored. The gloves, the long sleeves, the 1 and the celebration say "keeper". The rival keeper does not change.

The other way is to turn the rival keeper into a snowman. Then the owner of the skin would see it on the opponent, and all the active clips would change. Not recommended.

## 3. The banner

| Rule | Proposal |
| --- | --- |
| Dates | From release until 15 January 2027, 23:59:59 UTC, the end of the winter theme. Then 1 December to 15 January every year |
| Clock | The server's. The browser cannot open the banner |
| Price | 100 Shooz Coins or 1 ticket, as in All-Star Mix |
| Rates | 55 / 27 / 12 / 5 / 1, as in All-Star Mix |
| Pool | The 4 ordinary Commons and the 4 festive skins. **Every Rare or better is festive** |
| Promises | Epic or better within 10 pulls, Legendary or better within 50, as today |
| Counter | Its own, separate from All-Star Mix, kept until next December |
| Duplicates | Jersey Shards as today: 20 / 50 / 120 / 250 |
| Shard Shop | Festive skins during the season only, normal prices: 160 / 400 / 1,000 / 2,000 |
| After the season | Skins you own stay yours and can be worn all year. Nobody can get new ones until December |
| All-Star Mix | Never holds festive skins |
| "All skins" and "Full squad" counts | Festive skins are left out, so nobody is stuck at 14 of 18 |

### Simulation

`node scripts/gacha-economy/christmas.mjs`: 20,000 new players of each kind, with the player types of PB08 (assumptions, not real data) and weekly Ranked tickets of 1 / 2 / 5. All coins go into this banner. The figures are light / regular / heavy players.

**Chance to own the skin after 14 days**

| Option | Heron | Imp | Santa Bear | Snow Keeper | None of the four |
| --- | --- | --- | --- | --- | --- |
| **A. Every Rare or better is festive** (recommended) | 99 / 100 / 100% | 97 / 100 / 100% | 59 / 84 / 100% | 17 / 31 / 96% | 0 / 0 / 0% |
| B. All 18 skins, half of Rare or better festive | 91 / 99 / 100% | 74 / 95 / 100% | 35 / 60 / 97% | 9 / 17 / 53% | 1 / 0 / 0% |
| C. All 18 skins, equal chance | 69 / 92 / 100% | 47 / 76 / 99% | 20 / 36 / 85% | 9 / 17 / 49% | 12 / 1 / 0% |
| D. All four Mythic, a literal reading of PRD §5.2 | 5 / 9 / 48% | 4 / 9 / 27% | 4 / 9 / 23% | 5 / 9 / 22% | 83 / 69 / 24% |

- A needs no change to the draw itself.
- In a full season of 46 days, A gives all four skins to 36 / 99 / 100%.
- Players who already have coins saved do better than this.
- An extra promise of a Mythic by pull 40 would lift Snow Keeper to 21 / 81 / 100% in 14 days (with the present below). It is a new rule for one short season, so not recommended.

### Christmas present

PRD §5.3 names a Christmas event as a source of tickets. Proposal: **5 tickets, once per player per season**, given by the server when the wallet opens. After 14 days this moves Santa Bear to 68 / 88 / 100% and Snow Keeper to 21 / 34 / 99%. A present of 10 gives 75 / 92 / 100% and 24 / 38 / 100%. The tickets work on both banners.

## 4. The questions

**Number:** 16 candidates, 8 in each pack. At least 12 should pass; a question that fails is dropped, not repaired by guessing.

**When they appear**

| Mode | Rule |
| --- | --- |
| Casual, winter theme | 2 of the 7 slots |
| Casual, normal theme | No reserved slots |
| Daily | Not used. Today's and future Dailies stay as they are, the same for everybody |
| Ranked | Not used. The server chooses the questions, and the browser cannot ask for a pack |

The 8 ordinary questions lose the `christmas` tag and stay in the bank.

**Repeats**, simulated over 10 Casual matches with a bank of 204 (a one-off script, not in the repository):

| Festive questions, slots per match | Repeated questions per match |
| --- | --- |
| 8 and 3, today | 2.16 |
| 16 and 3 | 1.82 |
| **16 and 2** | **1.20** |
| 12 and 2 | 1.35 |
| No festive slots | 0.67 |

### Topics

**DRAFT, UNVERIFIED.** These are topics only. No answer has been written, and names, dates and scores below are still to be checked.

| # | Boxing Day Classics | Found so far |
| --- | --- | --- |
| 1 | Clubs that played in the English First Division on 26 December 1963 | Results in several sources |
| 2 | Scorers in chosen matches of that day | Scorers to be found |
| 3 | Starting XI, Manchester City against Leicester, 26 December 2021 | To be checked |
| 4 | Starting XI, Chelsea against Aston Villa, 26 December 2007 | To be checked |
| 5 | Starting XI, Manchester United against Newcastle, 26 December 2012 | To be checked |
| 6 | Clubs at home in one Premier League Boxing Day round | Season to be chosen |
| 7 | Managers in one Premier League Boxing Day round | Season to be chosen |
| 8 | Scorers in one Premier League Boxing Day round | Season to be chosen |

| # | Snow Match Legends | Found so far |
| --- | --- | --- |
| 1 | Porto XI, Toyota Cup, 13 December 1987, Tokyo | Line-up on RSSSF |
| 2 | Peñarol XI, same match | Line-up on RSSSF |
| 3 | USA XI against Costa Rica, 22 March 2013 | U.S. Soccer report |
| 4 | Costa Rica XI, same match | To be checked |
| 5 | Canada XI against Mexico, 16 November 2021, Edmonton | Reports found. Freezing cold; snow during the match is still to be checked |
| 6 to 8 | Three more snow matches | Still to be found |

Dropped: Premier League Boxing Day hat-tricks. The sources list only 7 players, too few for a rarity question.

Every question needs two fact checks by two different agents, following `docs/trivia-curation-guide.md`.

Starting sources: `rsssf.org/tablest/toyota87.html`, `ussoccer.com/usmnt-lineups/2013`, `canadasoccer.com/?p=19955`, and the Wikipedia pages of the 1963–64 First Division, the 1987 Intercontinental Cup and the Canada v Mexico match.

## 5. Order of work

The winter theme ends on 15 January, 17 days from now.

1. **Skins, banner and present together.** They carry a deadline: a day lost here is a day less to collect.
2. **Questions**, as soon as they pass. Each pack can go in by itself.
3. If time runs short, the questions wait for next December and the banner does not.

After step 1, remove the `christmas` tag from the 8 old questions even if the new ones are late.

## 6. Building it

- **Art:** apply the prototype and bake the sheets again. Existing sheets must stay byte for byte the same. Run the clip checks C1 to C12 for the new heads, in both themes.
- **Server:** banner dates on the server's clock; pool without festive skins for All-Star Mix; season check in `buyWithShards`; one-time mark for the present. A repeated request that began before closing time still returns its first result. Raise `SERVICE_VERSION` if a service changes shape. Whether the present needs a database migration is still to be checked; the owner is asked before any migration of `shooz_dev`.
- **Screens:** choose between two banners, days left, a "Christmas" mark in the Locker Room, counts without festive skins.
- **Tests to add or change:** opening and closing moment, All-Star Mix without festive skins, shop closed after the season, present given once under simultaneous requests, Daily and Ranked unchanged. `seed.test.ts` expects exactly 8 festive questions, and `curatedDatasetIntegrity.test.ts` looks for one in a winter match.

## 7. Decisions

| | Question | Recommendation |
| --- | --- | --- |
| D1 | Are the four skins, names, numbers and rarities good? | Yes, as in §2 |
| D2 | Snow Keeper as a striker, or as the rival keeper? | Striker |
| D3 | The banner of §3: every Rare or better festive, until 15 January, back each December? | Yes, option A |
| D4 | A present of 5 tickets for every player? | Yes |
| D5 | 16 candidate questions, Casual only, 2 per match? | Yes |
| D6 | Skins and banner first, questions after? | Yes |
