# PB16: audit before release

> Measured on 31 December 2026 on one MacBook with an M4 chip that was busy with other work (load 8 to 24), Christmas theme on. **Not tested: a physical phone, the real Safari, a login over Tailscale, the home server.** "WebKit" below is the engine that Playwright ships. It is close to Safari, but it is not Safari.

How to release: `docs/pb16-release-runbook.md`.

## 1. Acceptance criteria

One player went through the whole production build: Daily as a guest, sign in with a simulated Google and bring the collection, Ranked, Casual, all boards, ten pulls, Locker Room, both themes, sign out, sign in, delete the account. Six runs: Chrome at 320×568, 390×844, 844×390 and 1280×800; WebKit at 390×844 and 1280×800. No page error, no failed request, no sideways scrolling. (Deleting was not finished in the first run, 390×844 in Chrome, because the test script did not type the name. It worked in the other five.)

| ID | Result | Checked how |
| --- | --- | --- |
| `F01` | Works in these browsers | 18 matches of 7 questions; every total was the expected one (270) |
| `F02` | All 18 clips play; 60 FPS **not** proven for phones | §2. Sharpness was approved with each clip |
| `F03` | Works | Pictures of every screen at six sizes |
| `F04` | Works | Roster and rig tests; Locker Room in both engines |
| `F05` | Works | Ten pulls in every run. 300,000 simulated pulls per banner give the published rates to within 0.03 points. Casual 278 = 270 + 8 skin bonus |
| `F06` | Works | Ranked 270 with no bonus. Server clock and closing of the week: tests with PostgreSQL |
| `F07` | Works | Equal scores are ordered by who finished first. Global needs 10 Ranked matches, so only its empty state was seen here; its order is covered by tests |
| `F08` | Works | Christmas and Matchday in every run; the numbers in §2 are with snow |

## 2. Speed

| Where | Result |
| --- | --- |
| Chrome 1280×800 | 60 FPS in all 18 clips |
| Chrome, phone size, processor slowed down 4 times | 57 to 60 FPS in 16 clips. **Halfway Meteor Strike 38 to 46.** The first clip after loading 43 to 45, because of one short stall |
| WebKit, phone size | 54 to 60 FPS in most clips; Halfway Meteor Strike 51, No-Look / Rabona Wonder 45, the first clips 48 to 51 |
| Whole Casual match | 58.6 FPS in Chrome (slowed down) and in WebKit at phone size, 59.4 in WebKit at desktop size |

- Halfway Meteor Strike needs 7 to 8 ms of script per frame while the ball flies, spread over the pitch, the scene effects and Pixi. The bug hunt made the fire cheaper (about 10% less work per frame, the same picture), which adds only about 2 FPS. There is no single cause to remove, and a clip may not change its look without the owner. A physical phone decides whether it needs work.
- First visit: about 70 requests and 3.9 MB. Drawings are now kept by the browser for an hour; before, the browser asked for each one again at every visit.

## 3. WebGPU

Same page, same slowed-down processor, one run each: WebGPU was equal or slower in almost every clip (Halfway Meteor Strike 35 against 39 FPS, first clip 40 against 45), and Pixi gave about 500 warnings about textures that were removed while in use. **WebGL stays.** When a browser has no WebGL, Pixi already moves to WebGPU, and without that to a plain canvas; the lobby was seen working in both.

## 4. Security and fair play

| Checked | Result |
| --- | --- |
| Answers in the browser | No question text, answers or ids in the client files. The server checks every answer and the time |
| Answers on GitHub | The repository was public until 31 December 2026, with every answer in it. Now work happens in a private one, and the public copy has no questions in any commit. Somebody may have copied the 220 old questions; it had no forks and no stars |
| Secrets | None found in the files, the image or the git history |
| Known holes in packages | `pnpm audit --prod`: none |
| Requests from other sites | Refused (403) |
| Too many requests | New: 20 logins, 60 returns from Google, 60 matches, 600 other requests that write per visitor and minute |
| Test tools | New: off in production (`/animation-lab`, `?debug=1`, free coins) |
| Headers | New: no framing by other sites, no guessing of file types, no camera, microphone or location |
| Cookies behind the proxy | Fixed: the login cookie is also removed when the proxy reports `http` |
| Local data in the build | Fixed: the build no longer copies `.data` with the developer's wallets |
| Unexpected errors | New: written to the server log. Before, they disappeared |

Accepted, as decided in PB10: a guest can play the Daily and then play it again signed in on another browser. Looking an answer up with a search engine during the 25 seconds is possible in every trivia game.

## 5. Postponed items

| Item | Now |
| --- | --- |
| Internal PB numbers on screen | None left |
| Login limit | Done |
| `db:clean-guests` regularly | Done, once a day in the server |
| Database for the release | Prepared: PostgreSQL 17 in Docker Compose, a backup every day |
| `renamedKeys.ts` | Kept. It is small, does nothing on a new address, and still saves the guest collection of a device that was last used before the rename |
| Unstable `gachaPage` test | Fixed. It needed two taps within 350 ms; the test now holds the clock still |
| Web address | `shooz.albern.space`, decided 31 December 2026 |
| Google client | Made by the owner, 31 December 2026; not tested yet |
| `/privacy` | Approved by the owner, 31 December 2026 |

Tests after the Phase 4 bug hunt: 137 files, 2,378 passed, with PostgreSQL 14. On the PB16 code before it: 136 files, 2,360 passed; the server tests also passed with PostgreSQL 17 earlier the same day. Two full rounds before it failed in 3 and 4 PostgreSQL files on the very busy Mac, because those files wait for each other longer than the limit of two minutes. The limit is now ten minutes.
