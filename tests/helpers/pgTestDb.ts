import { join } from "node:path";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Client } from "pg";
import { createDb, type ShoozDb } from "@/db";

const TEST_DB_ADVISORY_LOCK_KEY = 918_273_645;

/** Refuses to touch any database whose name does not end in `_test`. */
export function assertSafeTestDatabaseUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("TEST_DATABASE_URL must be a valid PostgreSQL URL.");
  }
  const dbName = decodeURIComponent(parsed.pathname.replace(/^\/+/, ""));
  if (!dbName.endsWith("_test")) {
    throw new Error(
      `Refusing to run destructive DB tests against "${dbName || "(empty)"}": database name must end in "_test".`
    );
  }
  return rawUrl;
}

export interface TestPgHandle {
  readonly db: ShoozDb;
  readonly truncateAll: () => Promise<void>;
  readonly close: () => Promise<void>;
}

/**
 * Acquires a cross-worker PostgreSQL advisory lock so parallel Vitest files
 * never truncate the shared `_test` database out from under each other.
 */
export async function acquireTestPgDatabase(
  rawUrl: string
): Promise<TestPgHandle> {
  const safeUrl = assertSafeTestDatabaseUrl(rawUrl);
  const lockClient = new Client({ connectionString: safeUrl });
  await lockClient.connect();
  await lockClient.query("SELECT pg_advisory_lock($1)", [
    TEST_DB_ADVISORY_LOCK_KEY,
  ]);

  const handle = createDb(safeUrl);
  try {
    await migrate(handle.db, {
      migrationsFolder: join(process.cwd(), "drizzle"),
    });
  } catch (error) {
    await handle.close();
    await lockClient.query("SELECT pg_advisory_unlock($1)", [
      TEST_DB_ADVISORY_LOCK_KEY,
    ]);
    await lockClient.end();
    throw error;
  }

  return {
    db: handle.db,
    truncateAll: async () => {
      await handle.db.execute(
        sql`TRUNCATE TABLE ranked_week_results, ranked_closed_weeks, ranked_weeks, ranked_players, matches, wallets, players, "session", "account", "verification", "user", answer_pick_counts, missing_answer_reports RESTART IDENTITY CASCADE`
      );
    },
    close: async () => {
      try {
        await handle.close();
      } finally {
        try {
          await lockClient.query("SELECT pg_advisory_unlock($1)", [
            TEST_DB_ADVISORY_LOCK_KEY,
          ]);
        } finally {
          await lockClient.end();
        }
      }
    },
  };
}
