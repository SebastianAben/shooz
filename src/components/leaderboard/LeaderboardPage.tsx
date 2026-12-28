"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  LEADERBOARD_IDS,
  LEADERBOARD_RULES,
  RANKINGS_OFF,
  type LeaderboardId,
  type LeaderboardPage as Page,
  type LeaderboardRow,
  type LeaderboardsRepository,
} from "@/contracts/leaderboards";
import type { SkinDefinition } from "@/contracts/skins";
import { RANKED_RULES } from "@/contracts/ranked";
import { DivisionBadge } from "@/components/ranked/DivisionBadge";
import { formatPoints, formatTimeLeft, getDivisionMeta } from "@/components/ranked/rankedText";
import { ApiRequestError } from "@/repositories/api/apiClient";
import { ShirtThumbnail, useDevicePixelRatio } from "@/components/tabs/LockerRoomCanvas";

/** The shown time has minutes, so this is often enough. */
const CLOCK_STEP_MS = 20_000;

const BOARDS: Readonly<Record<LeaderboardId, { readonly label: string; readonly metric: string; readonly empty: string }>> = {
  daily: {
    label: "Daily",
    metric: "Points in today's Daily",
    empty: "No signed-in player has a place yet. Be the first.",
  },
  weekly: {
    label: "Weekly",
    metric: `Best ${RANKED_RULES.countedMatches} Ranked matches this week`,
    empty: "A new Ranked week. Nobody has finished a match yet.",
  },
  global: {
    label: "Global",
    metric: `Ranked rating · ${LEADERBOARD_RULES.globalMinMatches} matches needed`,
    empty: `Nobody has finished ${LEADERBOARD_RULES.globalMinMatches} Ranked matches yet.`,
  },
};

function detailText(board: LeaderboardId, row: LeaderboardRow): string {
  if (board === "daily") return `${row.detail} of 7 correct`;
  const division = row.division ? getDivisionMeta(row.division).label : "";
  if (board === "weekly") return `${division} · best match ${formatPoints(row.detail)}`;
  return `${division} · ${formatPoints(row.detail)} matches`;
}

function Row({ board, row, skin, dpr }: {
  readonly board: LeaderboardId;
  readonly row: LeaderboardRow;
  readonly skin: SkinDefinition | undefined;
  readonly dpr: number;
}) {
  return (
    <div className="board-row" data-me={row.isMe || undefined} data-top={row.rank <= 3 ? row.rank : undefined}>
      <span className="board-row__rank tabular font-display">{formatPoints(row.rank)}</span>
      <span className="board-row__shirt">{skin ? <ShirtThumbnail skin={skin} dpr={dpr} size={1} /> : null}</span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <span className="truncate text-sm font-semibold text-fg">{row.displayName}</span>
          {row.isMe ? <span className="shrink-0 text-xs font-bold text-gold">YOU</span> : null}
          {board !== "daily" && row.division ? <DivisionBadge division={row.division} size={16} className="shrink-0" /> : null}
        </span>
        <span className="tabular block truncate text-xs text-fg-secondary">{detailText(board, row)}</span>
      </span>
      <span className="board-row__score tabular font-display">{formatPoints(row.score)}</span>
    </div>
  );
}

function viewerNote(page: Page): string | null {
  if (!page.viewer.signedIn) return null;
  if (page.board === "global" && page.viewer.rankedMatches < LEADERBOARD_RULES.globalMinMatches) {
    return `${page.viewer.rankedMatches} of ${LEADERBOARD_RULES.globalMinMatches} Ranked matches played. Finish the rest to get a place.`;
  }
  if (page.me) return null;
  return page.board === "daily"
    ? "A place needs a finished Daily with at least one answer."
    : "Finish a Ranked match this week to get a place.";
}

export interface LeaderboardPageProps {
  readonly repo: LeaderboardsRepository;
  readonly skins: readonly SkinDefinition[];
  readonly initialBoard?: LeaderboardId;
  readonly refreshKey?: number;
  /** Undefined on a server without accounts. */
  readonly onSignIn?: () => void;
}

/** The three rankings: place, name, one number. */
export function LeaderboardPage({ repo, skins, initialBoard = "daily", refreshKey = 0, onSignIn }: LeaderboardPageProps) {
  const dpr = useDevicePixelRatio();
  const [board, setBoard] = useState<LeaderboardId>(initialBoard);
  const [page, setPage] = useState<Page | null>(null);
  const [msLeft, setMsLeft] = useState<number | null>(null);
  const [failed, setFailed] = useState<false | "error" | "off">(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const requestRef = useRef(0);
  const tabRefs = useRef<Partial<Record<LeaderboardId, HTMLButtonElement | null>>>({});

  const load = useCallback(
    (next: LeaderboardId): Promise<void> => {
      const request = ++requestRef.current;
      return repo.getPage(next).then(
        (answer) => {
          if (requestRef.current !== request) return;
          setPage(answer);
          setMsLeft(answer.resetsAtIso ? Date.parse(answer.resetsAtIso) - Date.now() : null);
          setFailed(false);
          setLoadingMore(false);
        },
        (error: unknown) => {
          if (requestRef.current !== request) return;
          setFailed(error instanceof ApiRequestError && error.code === RANKINGS_OFF ? "off" : "error");
          setLoadingMore(false);
        }
      );
    },
    [repo]
  );
  useEffect(() => {
    void load(board);
  }, [load, board, refreshKey]);

  // The time left counts down, and a new day or week starts with a new list.
  const resetsAtIso = page?.resetsAtIso ?? null;
  useEffect(() => {
    if (resetsAtIso === null) return;
    const check = () => {
      const left = Date.parse(resetsAtIso) - Date.now();
      setMsLeft(left);
      if (left <= 0) void load(board);
    };
    const timer = window.setInterval(check, CLOCK_STEP_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") check();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [resetsAtIso, board, load]);

  const loadMore = async () => {
    if (!page || page.nextOffset === null || loadingMore) return;
    const request = ++requestRef.current;
    setLoadingMore(true);
    try {
      const answer = await repo.getPage(page.board, page.nextOffset);
      if (requestRef.current !== request) return;
      // A new day or week began in between: the old rows belong to another ranking.
      if (answer.period !== page.period) {
        await load(page.board);
        return;
      }
      // Places can move between two pages; a player is then listed once, at the newer place.
      const newer = new Set(answer.rows.map((row) => row.displayName));
      const kept = page.rows.filter(
        (row) => !newer.has(row.displayName) && !(row.isMe && row.rank !== answer.me?.rank)
      );
      setPage({ ...answer, rows: [...kept, ...answer.rows] });
    } catch {
      if (requestRef.current === request) setFailed("error");
    } finally {
      if (requestRef.current === request) setLoadingMore(false);
    }
  };

  const shown = page?.board === board ? page : null;
  const note = shown ? viewerNote(shown) : null;
  const meBelow = shown?.me && !shown.rows.some((row) => row.isMe) ? shown.me : null;
  const skinById = (id: string) => skins.find((skin) => skin.id === id);

  const chooseTab = (next: LeaderboardId) => {
    if (next === board && !failed) return;
    setFailed(false);
    setBoard(next);
    // The same tab after an error: the board does not change, so nothing else would ask again.
    if (next === board) void load(next);
  };

  return (
    <section className="board" aria-labelledby="board-title">
      <h2 id="board-title" className="font-display text-display-1 text-gold uppercase">
        Leaderboard
      </h2>

      <div
        role="tablist"
        aria-label="Rankings"
        className="grid grid-cols-3 gap-1.5"
        onKeyDown={(event) => {
          const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
          if (step === 0) return;
          event.preventDefault();
          const next = LEADERBOARD_IDS[(LEADERBOARD_IDS.indexOf(board) + step + LEADERBOARD_IDS.length) % LEADERBOARD_IDS.length]!;
          chooseTab(next);
          tabRefs.current[next]?.focus();
        }}
      >
        {LEADERBOARD_IDS.map((id) => (
          <button
            key={id}
            ref={(element) => {
              tabRefs.current[id] = element;
            }}
            type="button"
            role="tab"
            id={`board-tab-${id}`}
            aria-selected={id === board}
            aria-controls="board-panel"
            tabIndex={id === board ? 0 : -1}
            onClick={() => chooseTab(id)}
            data-sfx="tap"
            className={`tactile-press notch-chip h-11 border px-2 text-sm font-semibold ${
              id === board ? "border-gold bg-overlay text-gold" : "border-line-strong bg-raised text-fg-secondary hover:text-fg"
            }`}
          >
            {BOARDS[id].label}
          </button>
        ))}
      </div>

      <div id="board-panel" role="tabpanel" tabIndex={0} aria-labelledby={`board-tab-${board}`} aria-busy={!shown && !failed} className="board__panel">
        <p className="flex flex-wrap items-baseline justify-between gap-x-3 px-1 text-xs font-semibold text-fg-secondary">
          <span>{BOARDS[board].metric}</span>
          {shown ? (
            <span className="tabular" data-testid="board-count">
              {formatPoints(shown.totalPlayers)} {shown.totalPlayers === 1 ? "player" : "players"}
              {shown.resetsAtIso && msLeft !== null ? ` · ${formatTimeLeft(msLeft)} left` : ""}
            </span>
          ) : null}
        </p>

        {failed === "off" ? <p className="board__message">Rankings are offline right now.</p> : null}
        {failed === "error" ? (
          <div role="alert" className="board__message">
            The ranking could not be loaded.
            <button type="button" onClick={() => { setFailed(false); void load(board); }} className="btn btn-secondary">
              <span className="btn-face h-11 px-4 text-sm">Try again</span>
            </button>
          </div>
        ) : null}

        {!shown && !failed ? (
          <div aria-label="Loading" role="status" className="grid gap-1">
            {Array.from({ length: 6 }, (_, index) => (
              <div key={index} className="board-row board-row--empty" />
            ))}
          </div>
        ) : null}

        {shown && shown.rows.length === 0 ? <p className="board__message">{BOARDS[board].empty}</p> : null}

        {shown && shown.rows.length > 0 ? (
          <ol className="grid gap-1" data-testid="board-rows">
            {shown.rows.map((row) => (
              <li key={row.displayName}>
                <Row board={board} row={row} skin={skinById(row.equippedSkinId)} dpr={dpr} />
              </li>
            ))}
          </ol>
        ) : null}

        {shown && shown.nextOffset !== null ? (
          <button type="button" onClick={() => void loadMore()} disabled={loadingMore} data-sfx="tap" className="btn btn-secondary w-full">
            <span className="btn-face h-11 px-4 text-sm">{loadingMore ? "Loading…" : "Show more"}</span>
          </button>
        ) : null}

        {meBelow ? (
          <div className="board__me" data-testid="board-me">
            <Row board={board} row={meBelow} skin={skinById(meBelow.equippedSkinId)} dpr={dpr} />
          </div>
        ) : null}

        {note ? <p className="px-1 text-sm text-fg-secondary">{note}</p> : null}
      </div>

      {shown && !shown.viewer.signedIn && onSignIn ? (
        <button type="button" onClick={onSignIn} data-sfx="tap" className="btn btn-secondary w-full">
          <span className="btn-face h-12 px-4 text-sm">Sign in to get a place</span>
        </button>
      ) : null}
    </section>
  );
}
