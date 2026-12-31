import { cleanOldGuests } from "@/db/cleanGuests";
import { logDbError } from "@/db";
import { startRepeatingJob } from "@/server/repeatingJob";

/** Once a day: guests who have not been back for 400 days are removed, as /privacy says. */
export function startOldGuestsJob(): void {
  startRepeatingJob({
    name: "Old guests",
    firstMs: 2 * 60 * 1000,
    everyMs: 24 * 60 * 60 * 1000,
    run: async () => {
      try {
        const { deletedCount } = await cleanOldGuests({ apply: true });
        if (deletedCount > 0) console.info(`Old guests removed: ${deletedCount}.`);
      } catch (error) {
        logDbError("removing old guests", error);
      }
    },
  });
}
