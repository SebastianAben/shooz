# PB10 Spec: Accounts, Guest Move and Player Profile

> **Status:** done, 29 Dec 2026. D1 to D10 approved by the owner on 27 Dec 2026 and built; a real Google login passed in Chrome. Not tested: Safari, real phones, login over Tailscale.
> **Sources:** PRD §6.2, §8, §11; `docs/pb08-gacha-spec.md` §3; code at `fdca8c5`.
> **Not here:** Ranked (PB11), leaderboards and public profiles (PB12), putting the game online (PB16).

## 1. What the code does today

| # | Finding | Evidence |
| --- | --- | --- |
| G1 | The browser makes its own device id, and whoever holds that id holds the wallet. It is random, so nobody can guess it, but scripts can read it and two requests put it in the address, where proxies log it. Fine for a guest, not for an account | `deviceId.ts`; `clientId` in the query of `apiTriviaRepository.ts:57` and `apiMatchRepository.ts:331` |
| G2 | **Any new guest can claim 2,000 coins**, 1,700 more than the starting 300, plus Playmaker. The move of old browser coins (PB08 D2) believes the number the browser sends | Temporary test: a new id that asks for 999,999 gets 2,000 |
| G3 | The Daily streak is only in the browser, so it can be edited and is lost with the browser data | `dailyProgressRepository.ts` |
| G4 | The server keeps 500 matches for all players together, then deletes the oldest finished ones. Profile numbers and leaderboards cannot be built on that | `MAX_STORED_ACTIVE_MATCHES`, `serverTriviaService.ts:93` |
| G5 | The PostgreSQL tables exist, but only the seed script uses them. There are no migration files, and no tables for users, sessions or wallets | `getDb` is used in `src/db/seed.ts` only |
| G6 | Wallets and matches are two separate files, so a guest cannot be moved in one step: a crash in between would move half | `.data/wallets.json`, `.data/local-state.json` |
| G7 | Moving to PostgreSQL is more than a new store. The wallet and match services answer at once; a database answers later. Both services, 15 routes and up to 13 test files have to change | `WalletStore`, `ServerTriviaStore` |

## 2. Decisions (approved 27 Dec 2026)

| # | Question | Decision |
| --- | --- | --- |
| D1 | Which login first | **Google only.** No passwords to keep, and Google handles a lost account. Email comes later if players ask: it needs a paid or free sending service and a domain. A username with a password needs a way back in when it is forgotten, which is email again |
| D2 | Where data lives | **PostgreSQL now**, for accounts, wallets, matches and Daily results. It fixes G4 and G6, and PB11 to PB13 need it anyway. Without `DATABASE_URL` the game keeps working as today, for guests only |
| D3 | First login on a device with progress | **Ask once:** "Bring this device's collection to your account?" with the skins and coins shown. *Bring it* moves everything. *Start fresh* leaves it with the guest |
| D4 | Login to an account that already has a collection | **No merging.** The account's collection is used; the guest's stays on that device and is back after signing out. Adding wallets together would let anyone make many guests and collect the free pulls and Daily coins of each |
| D5 | The 2,000 coin claim (G2) | **Close it.** Only testers have coins from before PB08, and those have been moved or can be added by hand |
| D6 | Signing out, and a phone used by several people | **Signing out removes everything of the account from that browser.** The device goes back to its own guest, or a new one if the guest was moved. Sound, theme and reduced motion stay. "Sign out everywhere" is in the profile |
| D7 | Display name | **Unique, 3 to 16 characters: letters, digits, underscore.** Upper and lower case count as the same name. The game suggests one, never the Google name. One change every 30 days. A list of rude words (English and Indonesian) and reserved names is refused; the owner can rename anyone with a script |
| D8 | Daily streak and history | **Counted by the server from finished Dailies.** The number in the browser is not copied. Testers may see a shorter streak |
| D9 | Profile page | Only the player sees it in PB10. Contents: §5 |
| D10 | Personal data and deleting an account | **Keep only the Google account number and the email.** No photo, no real name, no Google tokens. Deleting is in the profile and takes effect at once: §6 |

## 3. Login and identity

- **Library:** Better Auth 1.7.32, the current stable version (npm, 26 Dec 2026). Its package file accepts the Next.js, React, `pg`, Drizzle and Vitest versions in this repo. The alternative, Auth.js 5, is still a beta. The exact version is checked again when it is installed.
- **Session:** a cookie the browser's scripts cannot read, 30 days, renewed while the player is active. Sessions are looked up in the database on every request, so "sign out everywhere" works at once.
- **One rule for who is playing:** a single server function returns either the account from the session or the guest from the device id. An account id sent by the browser is never trusted.
- **Expired session:** the server answers "sign in again". It never continues as a guest without saying so, because the player would then lose that progress.
- **Other sites:** every request that changes something checks that it comes from the game's own address.
- **Device id:** no longer put in the address (G1). The id of a guest that was moved stops working.
- **When:** sign-in is in the lobby and on the Locker Room, Gacha and Leaderboard pages, never during a match. Guests can play everything they play today.

**Library trial, 27 Dec 2026.** Better Auth 1.7.32 with its Drizzle adapter on an in-memory PostgreSQL (PGlite), outside the repo. Google's answers were simulated; a login with the real Google is still to be done.

| Question | Result |
| --- | --- |
| Can the photo, real name and tokens be left out? | Yes. By default the library stores all of them, plus the IP address and browser name of each login. With the settings below none of them was in the database, also after a second login |
| Is an email required? | Yes, a login without one is refused. A name is not required |
| Sign out everywhere, deleting, requests from another site | The other browser is signed out at once; no row keeps the email or Google number; the foreign request gets 403 |

Settings to keep, with a test for each:

- Ask Google for `openid email` only (`disableDefaultScope`, `includeGrantedScopes: false`), so the name and photo are not requested.
- Database hooks blank the name, photo, tokens, IP address and browser name on every write; `updateAccountOnSignIn: false`.
- `disableImplicitLinking: true`. By default the library connects a second Google number to an existing account when the verified email is the same. Only the Google number may decide whose account it is. Tested in step 4: the second login is refused and returns to `/?error=account_not_linked`.
- The library's own `get-session` answer contains the session token, so scripts could read it. The game uses its own endpoint without the token, and the library's is closed. Done in step 4: only starting the login, the Google callback and signing out are open, everything else answers 404.

### Storage, as built (27 Dec 2026)

- `DATABASE_URL` chooses PostgreSQL for wallets and matches. If the database is down the server answers 503; it never falls back to the files, because the player would see an empty wallet.
- Everything a player owns points to `players.id` and is deleted with it. For a guest that id is the device id. Moving a guest can therefore be one change on the `players` row.
- A match is locked while it is read, checked and saved (`withMatch`). The wallet is called only after that, with `coinsPending` as the reminder, so coins are paid once even after a crash.
- A locked match answers 503 `MATCH_BUSY`, not 409: the match screen takes every 4xx as final and would not send the answer again.
- All finished matches are kept in PostgreSQL. The cap of 500 (G4) is only left in the file version.

### Login, as built (28 Dec 2026)

- **On or off:** accounts work only with `DATABASE_URL`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` all set. Otherwise everybody is a guest and the login answers 503 `ACCOUNTS_OFF`.
- **Who is playing:** `resolvePlayer` in `src/server/identity/`, used by every route that touches a player's data. A signed-in user without a `players` row has not chosen yet and gets 409 `ACCOUNT_SETUP_NEEDED` (§4).
- **A moved guest's device id** answers 409 `GUEST_MOVED`. Writes check it again inside the database transaction, with the `players` row locked, so a move in between cannot be passed.
- **Expired or revoked session:** 401 `SIGN_IN_AGAIN`. A second cookie without any id remembers that this browser was signed in, because browsers delete expired cookies by themselves.
- **Other sites:** `withSameOrigin` wraps every changing route; a test walks through all route files.
- **Login rate limit is off.** The library counts per IP address; behind the proxy it cannot tell visitors apart and would allow 3 logins per 10 seconds for all players together. Since PB16 the game counts by itself (`src/server/security/rateLimit.ts`): 20 logins per visitor and minute, with the visitor's address from the header that `SHOOZ_CLIENT_IP_HEADER` names. Without that setting there is no limit.
- **Tests with a simulated Google:** `scripts/dev/fake-google.mjs`, loaded with `NODE_OPTIONS=--import`. There is no test login in `src/`.
- **For the screens (step 6):** the game does not yet explain `SIGN_IN_AGAIN`, `GUEST_MOVED` or the `?error=` values of the login.

## 4. Moving a guest (D3, D4)

One database transaction, or nothing at all:

| Moved | Left behind |
| --- | --- |
| Coins, tickets, shards, skins, equipped skin, pity counters | Sound, theme, reduced motion (stay on the device) |
| Matches already paid, and request ids of past pulls, so nothing is paid twice | Streak kept in the browser (D8) |
| Matches, unpaid coins, Daily results, and today's Daily, so it cannot be played again | |
| Goal skin | |

- **Moved, never copied.** A guest can be moved once. Two tabs doing it at the same time give one result.
- **An unfinished pull** (`open_pull`) goes along when the guest is moved. It is dropped at every other login and at sign-out; otherwise it would spend the account's coins.
- **Known limit:** somebody can still play the Daily as a guest, then again with an account in another browser. Accounts cannot stop that. PB12 decides what counts for the Daily Leaderboard.
- **Known limit:** a player can make new guests until the first pulls are lucky, then sign up. This gives no advantage in Daily or Ranked.

### Accounts, as built (28 Dec 2026)

- **Choosing:** `GET /api/account` says `setupNeeded`, suggests a free name and shows what the guest of this device has. `POST /api/account/start` with `bring` or `fresh` and the name does it in one transaction. "The account has a `players` row" is the only sign that the choice was made.
- **Names (D7):** checked and unique in the database; `POST /api/account/name`; the owner renames with `pnpm account:rename <old> <new>`.
- **The wrong player:** all tabs share the login. Every answer therefore carries a tag of the player (a shortened hash of the id), and a request that changes something with another player's tag gets 409 `PLAYER_CHANGED`. The unfinished pull keeps the tag of the player who made it and is only ever sent for that player.
- **A moved guest:** the browser takes a new device id and only reads again. A pull or purchase is never sent again for the new guest.
- **Signing out:** `storageKeys.ts` lists every key as "device" or "player"; a test fails when a new key is missing there.
- **Deleting:** `POST /api/account/delete`; also removes the missing-answer reports of the player. Accounts are never created again by a request that was still running.
- **Old guests:** `pnpm db:clean-guests` (dry run) and `--apply`. Since PB16 the server also removes them by itself, two minutes after it starts and then once a day (`src/server/identity/oldGuestsJob.ts`).
- **For the screens (step 6):** call `getAccount()` before the wallet is loaded, and listen with `subscribeIdentityEvents`. The goal skin is only in the browser, so it does not come along to a second browser.

### Screens, as built (28 Dec 2026)

- **On or off:** `src/app/page.tsx` tells the game whether accounts are on. When they are off there is no button and `/api/account` is not asked.
- **Order:** `useAccount` asks who is playing first. The wallet and the Daily wait for that answer (`ready`), so a guest's things are never asked for with an account that has not chosen yet.
- **Sheets** (`src/components/account/AccountSheets.tsx`): sign in, bring or fresh, sign in again, player changed in another tab, change name, delete. "Bring", "sign in again" and "player changed" have no X, because the game cannot go on without an answer; "Not now, sign out" and "Play as a guest" are the ways out.
- **Coming back from Google:** `/?account=signed-in`, `/?account=confirm-delete` and `/?error=...`. The game removes them from the address as soon as they are read. Closing Google's page is not shown as an error.
- **Signing out, deleting and "player changed"** load the page again, so nothing of the old player stays in memory.
- **Privacy page:** `/privacy`. The owner still has to read it before the game goes public.

### Streak and profile numbers, as built (28 Dec 2026)

- `GET /api/account/profile` returns the numbers of the signed-in player only (`src/server/identity/playerProfile.ts`). Matches that were left early do not count.
- `GET /api/matches/daily-status` also returns the streak when there is a database, for guests too. The lobby and Full Time then use it instead of the browser's own count. A Daily without a single answer does not count.
- Without `DATABASE_URL` the browser's count is still used.

## 5. Profile (D9)

- Display name, and the equipped skin as the picture.
- Playing since, Daily streak now and best, matches played.
- Best score in Daily and in Casual, and goals per type (Tap In to Half Field Shot).
- Collection: owned of 14, with the rarity of each.
- Change name, sign out, sign out everywhere, delete account.

All numbers come from the server. The Ranked division is added in PB11. Pictures of the button, the login sheet, the "Bring it" question and the profile, on phone and desktop, come to the owner before the screens are built.

## 6. Privacy and deleting (D10)

- **Stored:** Google account number, email, display name, the dates of login, and game data. The email is never shown to other players and never sent anywhere.
- **Deleting:** the player types the display name to confirm, and signs in again when the last login is more than a day old. Account, sessions, wallet, matches and Daily results are removed. The counts of how often an answer is picked stay; they hold no player.
- **Guests** that have not been back for 400 days, the life of the device cookie, are removed.
- **Page:** a short Privacy page in English, linked from the login. This is not legal advice; the owner should read it before the game goes public.

## 7. What is needed from the owner

1. ~~Answers to D1 to D10.~~ Given, 27 Dec 2026.
2. ~~Permission to create two databases, `shooz_dev` and `shooz_test`, on the PostgreSQL that already runs on this Mac.~~ Given and created, 27 Dec 2026.
3. A Google login client from the Google Cloud Console. The steps and exact addresses follow after approval; the secret goes through a private card, never through the chat.

Google accepts `http://localhost`, but not a Wi-Fi address such as `192.168.0.101`. A login test on a phone therefore needs an HTTPS address. The Tailscale address of this Mac should work, because `ts.net` is on the public suffix list Google asks for; this is not tested yet. The final address waits for the name and domain (PRD §11).

Google's 100 test users and 7-day limit do not apply to an app that only asks for name, email and profile.

## 8. Order of work

1. Google login in a separate test copy, to answer the open checks of §3. *Done with a simulated Google; the real one follows with step 4.*
2. Database: tables, migrations, both services changed to wait for the database. The same tests run on memory, on files and on PostgreSQL. Players see no difference. *Done, 27 Dec 2026.*
3. A script that copies `.data/` into the database once. The files stay as they are. *Done, 27 Dec 2026: `pnpm db:import-local`.*
4. Sessions, the one identity function, D5, and the address checks. *Done with a simulated Google, 28 Dec 2026.*
5. Moving a guest, signing out, deleting, tests first. *Done, 28 Dec 2026, with the names of D7.*
6. Pictures for the owner, then the screens. *Pictures approved and screens built with a simulated Google, 28 Dec 2026.*
7. Server streak and profile numbers. *Done, 28 Dec 2026.*
8. Full tests, typecheck, lint, build in the copy, all screen sizes, documents. *Done, 29 Dec 2026, with a real Google login in Chrome.*

Steps 2, 4 and 5 are critical engineering and go to Gemini 4 Neon; the screens go to Claude Opus 5.6 (`rules.md` §9). The PM checks everything. Existing clips, sheets in `public/` and golden values do not change.

## 9. Done when

- A guest plays, pulls, signs in with Google and has the same collection on a second browser.
- Moving twice, from two tabs, or with a crash in the middle never doubles or loses anything.
- One player cannot read or change another player's wallet, match or profile, with or without a device id.
- After signing out, the browser holds nothing of the account.
- After deleting, no row in the database holds the player's email or Google number.
- Without `DATABASE_URL` the game works as before for guests.
- Not planned as passed: Safari and real phones, until they are really tested.
