import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool, type PoolConfig } from "pg";
import * as schema from "./schema";

export type ShoozDb = NodePgDatabase<typeof schema>;

export const DB_POOL_DEFAULTS = {
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
  statementTimeoutMs: 10_000,
  lockTimeoutMs: 2_000,
  idleInTransactionSessionTimeoutMs: 15_000,
  queryTimeoutMs: 12_000,
} as const;

export interface CreateDbOptions {
  readonly max?: number;
  readonly connectionTimeoutMillis?: number;
  readonly statementTimeoutMs?: number;
  readonly lockTimeoutMs?: number;
}

export interface DbHandle {
  readonly pool: Pool;
  readonly db: ShoozDb;
  readonly close: () => Promise<void>;
}

function buildPoolConfig(
  connectionString: string,
  options: CreateDbOptions = {}
): PoolConfig {
  const statementTimeout =
    options.statementTimeoutMs ?? DB_POOL_DEFAULTS.statementTimeoutMs;
  return {
    connectionString,
    max: options.max ?? DB_POOL_DEFAULTS.max,
    idleTimeoutMillis: DB_POOL_DEFAULTS.idleTimeoutMillis,
    connectionTimeoutMillis:
      options.connectionTimeoutMillis ?? DB_POOL_DEFAULTS.connectionTimeoutMillis,
    statement_timeout: statementTimeout,
    lock_timeout: options.lockTimeoutMs ?? DB_POOL_DEFAULTS.lockTimeoutMs,
    idle_in_transaction_session_timeout:
      DB_POOL_DEFAULTS.idleInTransactionSessionTimeoutMs,
    query_timeout: Math.max(statementTimeout + 2_000, DB_POOL_DEFAULTS.queryTimeoutMs),
  };
}

/**
 * Creates an isolated PostgreSQL pool and Drizzle client (useful for tests and CLI scripts).
 */
export function createDb(
  connectionString: string,
  options: CreateDbOptions = {}
): DbHandle {
  const pool = new Pool(buildPoolConfig(connectionString, options));
  // Prevent unhandled error events from crashing the process when an idle backend resets.
  pool.on("error", () => {});
  const db = drizzle(pool, { schema });
  return {
    pool,
    db,
    close: async () => {
      await pool.end();
    },
  };
}

/**
 * Unwraps PostgreSQL SQLSTATE codes through Drizzle's wrapped error `.cause` chain.
 */
export function getPgErrorCode(error: unknown): string | undefined {
  let cursor: unknown = error;
  for (let depth = 0; depth < 5 && cursor && typeof cursor === "object"; depth += 1) {
    const code = (cursor as { readonly code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) {
      return code;
    }
    cursor = (cursor as { readonly cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * Players only see "temporarily unavailable", so the reason goes to the server log.
 * Only the root cause: Drizzle's own message also holds the query values.
 */
export function logDbError(area: string, error: unknown): void {
  let root: unknown = error;
  for (let depth = 0; depth < 5 && root instanceof Error && root.cause; depth += 1) {
    root = root.cause;
  }
  const code = getPgErrorCode(error) ?? (root as { readonly code?: unknown } | null)?.code;
  const message = root instanceof Error ? root.message : "Unknown error";
  console.error(`[db] ${area} failed (${String(code ?? "no code")}): ${message}`);
}

interface GlobalDbContainer {
  __shoozPgPool?: Pool;
  __shoozPgPoolUrl?: string;
  __shoozDrizzleDb?: ShoozDb;
}

const globalForDb = globalThis as unknown as GlobalDbContainer;

/**
 * Returns a pooled Drizzle PostgreSQL client when DATABASE_URL is configured
 * (self-hosted home server or cloud), or null in local-first mode.
 */
export function getDb(
  connectionString: string | undefined = process.env.DATABASE_URL
): ShoozDb | null {
  const url = connectionString?.trim();
  if (!url) {
    return null;
  }

  if (globalForDb.__shoozPgPool && globalForDb.__shoozPgPoolUrl !== url) {
    const stalePool = globalForDb.__shoozPgPool;
    globalForDb.__shoozPgPool = undefined;
    globalForDb.__shoozPgPoolUrl = undefined;
    globalForDb.__shoozDrizzleDb = undefined;
    void stalePool.end().catch(() => {});
  }

  if (!globalForDb.__shoozPgPool) {
    const pool = new Pool(buildPoolConfig(url));
    pool.on("error", () => {});
    globalForDb.__shoozPgPool = pool;
    globalForDb.__shoozPgPoolUrl = url;
  }

  if (!globalForDb.__shoozDrizzleDb) {
    globalForDb.__shoozDrizzleDb = drizzle(globalForDb.__shoozPgPool, { schema });
  }

  return globalForDb.__shoozDrizzleDb;
}

export async function closeDb(): Promise<void> {
  if (globalForDb.__shoozPgPool) {
    const pool = globalForDb.__shoozPgPool;
    globalForDb.__shoozPgPool = undefined;
    globalForDb.__shoozPgPoolUrl = undefined;
    globalForDb.__shoozDrizzleDb = undefined;
    await pool.end();
  }
}

export * from "./schema";
