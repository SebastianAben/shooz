import { sql } from "drizzle-orm";
import { MATCH_CONFIG } from "@/contracts/game";
import { getDb, logDbError } from "@/db";
import { jsonNoStore } from "@/server/trivia";
import { loadCuratedDataset } from "@/server/trivia/datasetLoader";

export const dynamic = "force-dynamic";

/** For the container and the proxy: can this server really run a match? The reason stays in the log. */
export async function GET() {
  try {
    const { isSyntheticFallback, prompts } = loadCuratedDataset();
    if (isSyntheticFallback || prompts.length < MATCH_CONFIG.promptsPerMatch) {
      console.error("[health] The question files are missing or too short for a match.");
      return jsonNoStore({ ok: false }, 503);
    }
    // A database without our tables answers `select 1` too.
    await getDb()?.execute(sql`select 1 from matches limit 1`);
    return jsonNoStore({ ok: true }, 200);
  } catch (error) {
    logDbError("health check", error);
    return jsonNoStore({ ok: false }, 503);
  }
}
