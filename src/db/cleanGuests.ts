import { and, inArray, isNull, lt, sql } from "drizzle-orm";
import {
  closeDb,
  getDb,
  matches,
  missingAnswerReports,
  players,
  type FootballKrillionDb,
} from "./index";

export const DEFAULT_GUEST_RETENTION_DAYS = 400;
export const DEFAULT_CLEAN_BATCH_SIZE = 500;

export interface CleanOldGuestsOptions {
  readonly db?: FootballKrillionDb;
  readonly apply?: boolean;
  readonly olderThanDays?: number;
  readonly batchSize?: number;
  readonly nowMs?: number;
}

export interface CleanOldGuestsResult {
  readonly apply: boolean;
  readonly olderThanDays: number;
  readonly cutoffIso: string;
  readonly matchedCount: number;
  readonly deletedCount: number;
  readonly batches: number;
}

/**
 * Removes guests (never accounts) whose `last_seen_at` is older than `olderThanDays` (default 400).
 * Dry-run by default; pass `apply: true` to delete in batches.
 */
export async function cleanOldGuests(
  options: CleanOldGuestsOptions = {}
): Promise<CleanOldGuestsResult> {
  const apply = options.apply === true;
  const olderThanDays = Math.max(
    1,
    Math.floor(options.olderThanDays ?? DEFAULT_GUEST_RETENTION_DAYS)
  );
  const batchSize = Math.max(
    1,
    Math.min(5_000, Math.floor(options.batchSize ?? DEFAULT_CLEAN_BATCH_SIZE))
  );
  const nowMs = options.nowMs ?? Date.now();
  const cutoff = new Date(nowMs - olderThanDays * 24 * 60 * 60 * 1000);

  const db = options.db ?? getDb();
  if (!db) {
    throw new Error("DATABASE_URL must be set to clean old guests.");
  }

  const [countRow] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(players)
    .where(and(isNull(players.userId), lt(players.lastSeenAt, cutoff)));
  const matchedCount = countRow?.count ?? 0;

  if (!apply || matchedCount === 0) {
    return {
      apply,
      olderThanDays,
      cutoffIso: cutoff.toISOString(),
      matchedCount,
      deletedCount: 0,
      batches: 0,
    };
  }

  let deletedCount = 0;
  let batches = 0;

  while (true) {
    const batchDeleted = await db.transaction(async (tx) => {
      const selected = await tx.execute(sql`
        SELECT id FROM players
        WHERE user_id IS NULL
          AND last_seen_at < ${cutoff}
        ORDER BY last_seen_at ASC
        LIMIT ${batchSize}
        FOR UPDATE SKIP LOCKED
      `);
      const ids = selected.rows
        .map((row) => (row as { readonly id?: unknown }).id)
        .filter((id): id is string => typeof id === "string" && id.length > 0);
      if (ids.length === 0) {
        return 0;
      }

      await tx.delete(missingAnswerReports).where(
        inArray(
          missingAnswerReports.matchId,
          tx
            .select({ id: matches.id })
            .from(matches)
            .where(inArray(matches.playerId, ids))
        )
      );

      const deleted = await tx
        .delete(players)
        .where(
          and(
            inArray(players.id, ids),
            isNull(players.userId),
            lt(players.lastSeenAt, cutoff)
          )
        )
        .returning({ id: players.id });
      return deleted.length;
    });

    if (batchDeleted === 0) {
      break;
    }
    deletedCount += batchDeleted;
    batches += 1;
    if (batchDeleted < batchSize) {
      break;
    }
  }

  return {
    apply,
    olderThanDays,
    cutoffIso: cutoff.toISOString(),
    matchedCount,
    deletedCount,
    batches,
  };
}

export async function runCleanGuestsCli(
  argv: readonly string[]
): Promise<void> {
  let apply = false;
  let olderThanDays = DEFAULT_GUEST_RETENTION_DAYS;
  let batchSize = DEFAULT_CLEAN_BATCH_SIZE;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--apply") {
      apply = true;
    } else if (arg === "--days" && argv[i + 1]) {
      const parsed = Number(argv[i + 1]);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error("--days must be a positive integer.");
      }
      olderThanDays = parsed;
      i += 1;
    } else if (arg === "--batch-size" && argv[i + 1]) {
      const parsed = Number(argv[i + 1]);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error("--batch-size must be a positive integer.");
      }
      batchSize = parsed;
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  try {
    const result = await cleanOldGuests({ apply, olderThanDays, batchSize });
    if (result.apply) {
      console.log(
        `Deleted ${result.deletedCount} guest(s) older than ${result.olderThanDays} days in ${result.batches} batch(es) (cutoff ${result.cutoffIso}).`
      );
    } else {
      console.log(
        `Dry run: ${result.matchedCount} guest(s) older than ${result.olderThanDays} days would be deleted (cutoff ${result.cutoffIso}). Pass --apply to delete.`
      );
    }
  } finally {
    await closeDb();
  }
}
