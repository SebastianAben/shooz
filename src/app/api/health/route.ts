import { sql } from "drizzle-orm";
import { getDb, logDbError } from "@/db";
import { jsonNoStore } from "@/server/trivia";
import { loadCuratedDataset } from "@/server/trivia/datasetLoader";

export const dynamic = "force-dynamic";

/** For the container and the proxy: can this server really run a match? The reason stays in the log. */
export async function GET() {
  try {
    if (loadCuratedDataset().isSyntheticFallback) {
      console.error("[health] The question files are missing; the server would use test questions.");
      return jsonNoStore({ ok: false }, 503);
    }
    await getDb()?.execute(sql`select 1`);
    return jsonNoStore({ ok: true }, 200);
  } catch (error) {
    logDbError("health check", error);
    return jsonNoStore({ ok: false }, 503);
  }
}
