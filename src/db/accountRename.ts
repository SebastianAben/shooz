import { and, eq, isNotNull, ne, sql } from "drizzle-orm";
import { validateDisplayName } from "@/server/identity/displayName";
import { TriviaServiceError } from "@/server/wallet/serviceError";
import {
  closeDb,
  getDb,
  getPgErrorCode,
  players,
  type FootballKrillionDb,
} from "./index";

export interface RenameAccountResult {
  readonly oldDisplayName: string;
  readonly newDisplayName: string;
}

/**
 * Owner administrative rename: ignores the 30-day cooldown while still enforcing
 * format, blocklist, and case-insensitive uniqueness on accounts.
 */
export async function renameAccountDisplayName(
  db: FootballKrillionDb,
  oldName: string,
  newName: string
): Promise<RenameAccountResult> {
  const trimmedOld = oldName.trim();
  if (trimmedOld.length === 0) {
    throw new TriviaServiceError(
      400,
      "INVALID_DISPLAY_NAME",
      "Current display name is required."
    );
  }
  const validatedNew = validateDisplayName(newName);

  try {
    return await db.transaction(async (tx) => {
      const [target] = await tx
        .select({
          id: players.id,
          displayName: players.displayName,
        })
        .from(players)
        .where(
          and(
            isNotNull(players.userId),
            sql`lower(${players.displayName}) = lower(${trimmedOld})`
          )
        )
        .for("update");

      if (!target || !target.displayName) {
        throw new TriviaServiceError(
          404,
          "ACCOUNT_NOT_FOUND",
          "No account found with that display name."
        );
      }

      const [conflict] = await tx
        .select({ id: players.id })
        .from(players)
        .where(
          and(
            sql`lower(${players.displayName}) = lower(${validatedNew})`,
            ne(players.id, target.id)
          )
        )
        .limit(1);

      if (conflict) {
        throw new TriviaServiceError(
          409,
          "NAME_TAKEN",
          "That display name is already taken."
        );
      }

      await tx
        .update(players)
        .set({ displayName: validatedNew })
        .where(eq(players.id, target.id));

      return {
        oldDisplayName: target.displayName,
        newDisplayName: validatedNew,
      };
    });
  } catch (error) {
    if (getPgErrorCode(error) === "23505") {
      throw new TriviaServiceError(
        409,
        "NAME_TAKEN",
        "That display name is already taken."
      );
    }
    throw error;
  }
}

export async function runAccountRenameCli(
  argv: readonly string[]
): Promise<void> {
  const [oldName, newName] = argv;
  if (!oldName || !newName || argv.length !== 2) {
    console.error("Usage: pnpm account:rename <oldDisplayName> <newDisplayName>");
    process.exitCode = 1;
    return;
  }

  const db = getDb();
  if (!db) {
    console.error("DATABASE_URL must be set to rename an account.");
    process.exitCode = 1;
    return;
  }

  try {
    await renameAccountDisplayName(db, oldName, newName);
    console.log("Account display name updated.");
  } finally {
    await closeDb();
  }
}
