import { resolve } from "node:path";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { createDb } from "./index";

/** The same migrations and the same record of them as `pnpm db:migrate`, without the development tools. */
export async function runMigrateCli(migrationsFolder = resolve("drizzle")): Promise<void> {
  const url = process.env.DATABASE_URL?.trim();
  if (!url) throw new Error("DATABASE_URL must be set to migrate.");
  // A migration may take longer than a request of a player.
  const { db, close } = createDb(url, { max: 1, statementTimeoutMs: 10 * 60_000, lockTimeoutMs: 30_000 });
  try {
    await migrate(db, { migrationsFolder });
    console.log("Migrations are up to date.");
  } finally {
    await close();
  }
}
