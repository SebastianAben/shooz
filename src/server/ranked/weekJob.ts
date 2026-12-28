import { closeDb, getDb } from "@/db";
import { getServerTriviaService } from "@/server/trivia";
import { closeRankedWeeks } from "./closeWeeks";

const EVERY_MS = 5 * 60 * 1000;
const FIRST_MS = 15 * 1000;

const holder = globalThis as unknown as { __shoozRankedWeekJob?: ReturnType<typeof setTimeout> };

/** Closes weeks while the server runs. Weeks that ended while it was off are closed after the start. */
export function startRankedWeekJob(): void {
  clearTimeout(holder.__shoozRankedWeekJob);
  const plan = (delayMs: number) => {
    holder.__shoozRankedWeekJob = setTimeout(() => void run(), delayMs);
    // The timer alone must not keep a stopping server alive.
    holder.__shoozRankedWeekJob.unref();
  };
  const run = async () => {
    try {
      const db = getDb();
      if (db) {
        const { closedWeeks, paidPlayers, failedPayments } = await closeRankedWeeks({ db, service: getServerTriviaService() });
        if (closedWeeks.length > 0 || paidPlayers > 0 || failedPayments > 0) {
          console.info(`Ranked weeks closed: ${closedWeeks.join(", ") || "none"}. Players paid: ${paidPlayers}, failed: ${failedPayments}.`);
        }
      }
    } catch (error) {
      console.error("Ranked weeks could not be closed. Next try in five minutes.", error);
    }
    plan(EVERY_MS);
  };
  plan(FIRST_MS);
}

export async function runCloseWeeksCli(): Promise<void> {
  const db = getDb();
  if (!db) throw new Error("DATABASE_URL must be set to close Ranked weeks.");
  try {
    const result = await closeRankedWeeks({ db, service: getServerTriviaService() });
    console.log(`Closed weeks: ${result.closedWeeks.join(", ") || "none"}`);
    console.log(`Players paid: ${result.paidPlayers}, failed: ${result.failedPayments}`);
  } finally {
    await closeDb();
  }
}
