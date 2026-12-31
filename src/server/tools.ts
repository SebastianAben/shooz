/**
 * The scripts of package.json for the server, where there is no source code and no Vite.
 * Built by scripts/build-server-tools.mjs into one file: node tools/tools.mjs <command>
 */
import { runAccountRenameCli } from "@/db/accountRename";
import { runCleanGuestsCli } from "@/db/cleanGuests";
import { runMigrateCli } from "@/db/migrate";
import { runCloseWeeksCli } from "@/server/ranked/weekJob";

const COMMANDS: Readonly<Record<string, (args: readonly string[]) => Promise<void>>> = {
  migrate: () => runMigrateCli(),
  "account-rename": runAccountRenameCli,
  "clean-guests": runCleanGuestsCli,
  "close-weeks": () => runCloseWeeksCli(),
};

const [name = "", ...args] = process.argv.slice(2);
const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
if (!command) {
  console.error(`Usage: node tools/tools.mjs <${Object.keys(COMMANDS).join(" | ")}>`);
  process.exitCode = 1;
} else {
  try {
    await command(args);
  } catch (error) {
    // Drizzle's own message holds the query; the reason is in its cause.
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
    console.error(`${name} failed:`, cause instanceof Error ? cause.message : "Unexpected error");
    process.exitCode = 1;
  }
}
