# Casual Question Topics — Product & Engineering Spec

| Attribute | Value |
| --- | --- |
| Status | Approved (`D1`–`D10` locked by owner on 2 Jan 2027) |
| Branch / Worktree | `feat/casual-question-topics` |
| Scope | Casual-only question topics, longest-unseen Casual anti-repeat, forfeit rare-example hardening, +66 curated prompts (`+30` National Teams, `+36` Managers) |

---

## 1. Locked Product Decisions (`D1`–`D10`)

| ID | Decision |
| --- | --- |
| **D1** | **Casual Mode only.** Daily remains one shared global mixed pack per UTC day; Ranked remains the standardized fair mixed pool (0 skin bonus). |
| **D2** | **Full launch.** Ship `General` + all 4 focused topics (`Clubs`, `National Teams`, `Players`, `Managers`) together once the new curated questions pass two independent audits. |
| **D3** | **Strict `answerEntityType` mapping.** Every question in a focused topic requires an answer of that exact entity type (`club` → `Clubs`, `country` → `National Teams`, `player` → `Players`, `manager` → `Managers`). `General` includes all eligible Casual prompts (including `stadium`). |
| **D4** | **English UI labels & terminology.** Use **Topic** (never *Theme*, which is reserved for `ThemeId`: `matchday` / `christmas`). Labels: `General`, `Clubs`, `National Teams`, `Players`, `Managers`. |
| **D5** | **UI pattern.** Split row `[Topic ▾] [PLAY CASUAL]` in the Lobby sticky CTA bar (only when Casual is selected) opening a notched Bottom Sheet (`Choose a topic`, `role="radiogroup"`), reused at Full Time (`[Topic ▾] [Play again]`). Plus Kick-Off second line, Match Menu indicator, Desktop HUD `CASUAL · <TOPIC>` (`≥1280px`), Share card text, and `lastCasualTopic` persisted in `UserPreferences`. |
| **D6** | **Winter / Christmas interaction (PB15).** In `General`, preserve PB15's exact 2 festive questions in winter. In focused topics, do **not** reserve or force festive slots: matching festive questions participate naturally (capped at ≤ 2 when non-festive questions are available), and off-topic festive questions are never injected. |
| **D7** | **Economy & forfeit protection.** Keep the approved Casual Shooz Coins formula unchanged. Close the early-forfeit rare-example leak: `completeMatch` only returns `rareExamples` for prompts actually played/shown (never unplayed prompts after an early quit). |
| **D8** | **Curated pool threshold (`≥ 56` core per focused topic).** Curate **+30** `country` prompts (`26 → 56`) and **+36** `manager` prompts (`20 → 56`) with varied question shapes, official sources, and **2 independent fact audits by different models**. |
| **D9** | **Upgrade Casual anti-repeat.** Replace the 2-match exclusion window with **longest-unseen first** ordering (using global Casual match history across topics, still excluding today's Daily prompts). |
| **D10** | **Mode pools for new prompts.** New curated prompts enter `modePools: ["casual", "ranked"]` first so the live Daily deterministic rotation is untouched until an explicit `00:00 UTC` release. |

---

## 2. Domain Contracts & API

### 2.1 `QuestionTopic` Contract (`src/contracts/game.ts`)

```ts
export type QuestionTopic =
  | "general"
  | "club"
  | "national_team"
  | "player"
  | "manager";

export const QUESTION_TOPICS: readonly QuestionTopic[] = [
  "general",
  "club",
  "national_team",
  "player",
  "manager",
] as const;
```

Entity mapping (`answerEntityType`):
- `"general"` → any eligible Casual prompt
- `"club"` → `prompt.answerEntityType === "club"`
- `"national_team"` → `prompt.answerEntityType === "country"`
- `"player"` → `prompt.answerEntityType === "player"`
- `"manager"` → `prompt.answerEntityType === "manager"`

UI Metadata:

| Topic ID | Label | Sheet Description | Lucide Icon |
| --- | --- | --- | --- |
| `general` | `General` | `A mix of everything.` | `Shuffle` |
| `club` | `Clubs` | `Leagues, cups and club football.` | `Shield` |
| `national_team` | `National Teams` | `World Cups, EUROs and more.` | `Globe` |
| `player` | `Players` | `Line-ups, scorers and transfers.` | `Users` |
| `manager` | `Managers` | `The people in the dugout.` | `ClipboardList` |

### 2.2 Match & Storage Contracts (`src/contracts/trivia.ts`, `src/contracts/repositories.ts`)
- `CreateMatchInput`: add optional `readonly topic?: QuestionTopic;` (only sent for Casual).
- `MatchState`: add optional `readonly topic?: QuestionTopic;` (resolved `"general"` for Casual default; omitted or undefined for Daily/Ranked).
- `MatchSummary`: add optional `readonly topic?: QuestionTopic;` (persisted inside JSONB `matches.state` — **no PostgreSQL migration needed**).
- `UserPreferences`: add optional `readonly lastCasualTopic?: QuestionTopic;` (sanitized on read, defaults to `"general"`).
- `SERVICE_VERSION`: bump `18 → 19`.

### 2.3 API Validation (`POST /api/matches` & `serverTriviaService`)
- Keep browser-supplied `packId` ignored/ineffective (preserving Phase 4 security fix).
- Validate `body.topic`:
  - If omitted / `undefined`: defaults to `"general"` for Casual, ignored for Daily/Ranked.
  - If not a valid `QuestionTopic`: throw `400 INVALID_TOPIC`.
  - If `mode !== "casual"` and `topic !== undefined && topic !== "general"`: throw `400 TOPIC_NOT_ALLOWED`.
  - If filtered non-Daily topic pool has fewer than `7` prompts: throw `409 TOPIC_UNAVAILABLE` (never silently fall back to off-topic prompts or today's Daily).

---

## 3. Selection, Anti-Repeat & Forfeit Logic (`src/server/trivia/serverTriviaService.ts`)

### 3.1 Longest-Unseen First (D9)
- Fetch up to `MAX_STORED_RECENT_MATCHES` (50) recent Casual matches from `store.listRecentPromptIds(clientId, "casual", MAX_STORED_RECENT_MATCHES)` (ordered newest match first), supplemented by client `recentPromptIds` as secondary fallback for prompts not yet in server history.
- Assign each seen prompt its earliest (most recent) index `seenRank` (`0` = seen in most recent match, larger = seen longer ago; unseen = `Infinity`).
- Group/sort candidates by **descending `seenRank`** (unseen first, then oldest seen, ..., latest seen last), breaking ties (same match bucket or both unseen) with `shuffleWithRng(..., rng)`.
- Always exclude today's Daily prompts (`getTodayDailyPromptIds()`). Never relax topic filter to pull off-topic prompts.

### 3.2 Winter / Christmas Rule (D6)
- **`topic === "general"` & `theme === "christmas"`:** preserve PB15 exactly — reserve `FESTIVE_SLOTS = 2` festive questions (chosen longest-unseen first) + `5` non-festive questions (chosen longest-unseen first), filling any shortfall from remaining longest-unseen prompts, then shuffle final 7.
- **`topic !== "general"` & `theme === "christmas"`:** do **not** reserve festive slots. Pick longest-unseen first from the topic pool, capping festive questions at `2` when enough non-festive topic questions exist, then shuffle final 7.

### 3.3 Early-Forfeit Rare-Example Hardening (D7)
- In `finishMatchInTx` & `completeMatch`:
  - For Casual matches that finish normally (`!forfeit`), `shownPromptCount` is `match.promptIds.length` (all 7).
  - For Casual matches that are forfeited early (`forfeit === true`), `shownPromptCount` is `match.results.length` (only questions actually played/evaluated before quitting — or `Math.min(match.promptIds.length, match.results.length)`).
  - `completeMatch` passes `completed.promptIds.slice(0, completed.shownPromptCount)` to `getPostMatchRareExamples` for **all** modes (not just one-prompt-at-a-time modes), so unplayed questions on an early Casual forfeit never leak rare examples.

---

## 4. UI / UX Specification (D4, D5)

1. **Lobby Sticky CTA Bar (`PlayLobby.tsx`):**
   - Only when `selectedMode === "casual"`, render a split row:
     - Left (`flex-1 min-w-0` / ~45% width): tactile button with two lines: small muted `Topic` label + bold current topic label (`General`, `Clubs`, `National Teams`, `Players`, `Managers`) + downward chevron. `aria-haspopup="dialog"`, accessible name `Topic: <Label>`.
     - Right (`flex-[1.15]` / ~55% width): primary `Play Casual` CTA (exact same height `52px` mobile / `48px` desktop — **0 px added vertical height**).
   - When playing Casual from a completed Daily card (`isSelectedDailyComplete`), keep the existing 2-button grid (`Play Casual` + `Share result`) and launch with `general` (preserving the saved `lastCasualTopic` preference without changing it).
2. **Topic Picker Sheet (`TopicPickerSheet.tsx`):**
   - Uses existing `Sheet` component (extending `Sheet` with optional `initialFocusRef` so focus lands on the currently selected radio row).
   - Title: `Choose a topic`. Subtitle: `Casual only. Daily and Ranked stay mixed.`
   - `role="radiogroup"`, 5 `role="radio"` rows (`min-h-12`, 2 columns on compact landscape viewports).
   - Emerald active border, filled 8×8 pixel pip, and check mark (consistent with Shooz arcade tokens; no per-topic rainbow colors).
   - **Keyboard:** Arrow keys move the active option without closing; `Enter`/`Space` or click confirms and closes, returning focus to the Topic button; `Escape` cancels without changing the saved topic.
3. **Kick-Off Plate (`KickOffPlate.tsx`):**
   - When Casual & `topic !== "general"`, display a crisp second uppercase line below `KICK OFF!` (e.g., `CLUBS`, `NATIONAL TEAMS`), and include the topic in `MatchAnnouncer` live text.
4. **Match HUD (`MatchHud.tsx`) & Match Menu (`MatchMenuSheet.tsx`):**
   - Mobile (`<1280px`): keep the `CASUAL` chip unchanged to protect tight horizontal HUD space; display the active topic row inside `MatchMenuSheet`.
   - Desktop (`≥1280px`): show `CASUAL · CLUBS` (when `topic !== "general"`) on the mode chip.
5. **Full Time (`FullTimeCard.tsx`) & Share (`shareText.ts`):**
   - Header mode chip shows `CASUAL · CLUBS` (when `topic !== "general"`).
   - Primary action bar for Casual uses the exact same split row `[Topic: <Label> ▾] [Play again]` (picking a new topic updates `lastCasualTopic` and changes what `Play again` launches!).
   - Share first line: `Shooz — Casual Mode · <TopicLabel>` when `topic !== "general"`; `General` preserves today's exact share string.

---

## 5. Content Curation Plan (`D8`, `D10`)

- Target: **≥ 56 core prompts** in every focused topic (`club`: 76 ✅, `player`: 62 ✅, `country`: 26 → **≥ 56**, `manager`: 20 → **≥ 56**).
- Batches in `data/trivia-drafts/`:
  - `ct-NT1.json`: 16 National Teams (`country`) prompts — champions, finalists, hosts, Olympic medalists, Nations League Finals.
  - `ct-NT2.json`: 16 National Teams (`country`) prompts — classic World Cup / Copa América / AFC Asian Cup / Gold Cup / Olympics knockouts (no Czech Republic post-1993 overlap).
  - `ct-MG1.json`: 13 Managers (`manager`) prompts — domestic league & cup winning managers.
  - `ct-MG2.json`: 13 Managers (`manager`) prompts — continental/international trophy winners & club permanent managers.
  - `ct-MG3.json`: 13 Managers (`manager`) prompts — more club & national-team permanent managers + distinct UCL/WC QF match-sheet coaches.
- Every batch undergoes **2 independent fact audits by 2 different models** from the drafter, logged in `data/trivia-drafts/audit-CT.md`. Only `PASS` items merge into `src/data/trivia/prompts.json` & `src/data/trivia/entities.json`.
- Add integrity gate in `tests/server/curatedDatasetIntegrity.test.ts` verifying `>= 56` non-festive prompts for every focused `answerEntityType` (`club`, `country`, `player`, `manager`).
