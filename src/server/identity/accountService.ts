import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import type {
  AccountStartChoice,
  AccountStatus,
  GuestPreview,
} from "@/contracts/account";
import { CHRISTMAS_PRESENT_TICKETS, christmasSeasonAt } from "@/contracts/christmasSeason";
import { GACHA_ECONOMY } from "@/contracts/gacha";
import { DEVICE_ID_PATTERN } from "@/contracts/repositories";
import {
  DB_POOL_DEFAULTS,
  authUsers,
  getPgErrorCode,
  logDbError,
  matches,
  missingAnswerReports,
  players,
  wallets,
  type ShoozDb,
  type WalletRow,
} from "@/db";
import { TriviaServiceError, isTriviaServiceError } from "@/server/wallet/serviceError";
import { countChristmasPresents, createDefaultWallet, withChristmasPresent } from "@/server/wallet/walletStore";
import {
  DISPLAY_NAME_CHANGE_COOLDOWN_MS,
  generateSuggestedDisplayName,
  validateDisplayName,
} from "./displayName";
import {
  computePlayerTag,
  touchPlayerLastSeenIfStale,
  walletAdvisoryLockKeys,
} from "./playerIdentity";

export const RECENT_SIGN_IN_WINDOW_MS = 24 * 60 * 60 * 1000;

const PG_UNIQUE_VIOLATION = "23505";
const PG_LOCK_NOT_AVAILABLE = "55P03";

function getPgConstraintName(error: unknown): string | undefined {
  let cursor: unknown = error;
  for (let depth = 0; depth < 5 && cursor && typeof cursor === "object"; depth += 1) {
    const constraint = (cursor as { readonly constraint?: unknown }).constraint;
    if (typeof constraint === "string" && constraint.length > 0) {
      return constraint;
    }
    cursor = (cursor as { readonly cause?: unknown }).cause;
  }
  return undefined;
}

function mapAccountDbError(area: string, error: unknown): never {
  if (isTriviaServiceError(error)) {
    throw error;
  }
  const code = getPgErrorCode(error);
  if (code === PG_UNIQUE_VIOLATION) {
    const constraint = getPgConstraintName(error);
    if (constraint === "players_display_name_lower_uq") {
      throw new TriviaServiceError(
        409,
        "NAME_TAKEN",
        "That display name is already taken."
      );
    }
    if (constraint === "players_user_id_unique") {
      throw new TriviaServiceError(
        409,
        "ACCOUNT_HAS_COLLECTION",
        "This account already has a collection."
      );
    }
  }
  if (code === PG_LOCK_NOT_AVAILABLE) {
    throw new TriviaServiceError(
      503,
      "ACCOUNT_BUSY",
      "Account is busy. Please try again."
    );
  }
  logDbError(area, error);
  throw new TriviaServiceError(
    503,
    "DATABASE_UNAVAILABLE",
    "Database is temporarily unavailable."
  );
}

function isUntouchedDefaultWallet(row: WalletRow | undefined): boolean {
  if (!row) return true;
  const def = createDefaultWallet();
  const presents = countChristmasPresents(row.paidMatchIds);
  if (
    row.shoozCoins !== def.shoozCoins ||
    row.gachaTickets !== def.gachaTickets + presents * CHRISTMAS_PRESENT_TICKETS ||
    row.jerseyShards !== def.jerseyShards ||
    row.equippedSkinId !== def.equippedSkinId ||
    row.ownedSkinIds.length !== 1 ||
    row.ownedSkinIds[0] !== GACHA_ECONOMY.starterSkinId ||
    row.paidMatchIds.length > presents ||
    row.recentRequests.length > 0
  ) {
    return false;
  }
  for (const pity of Object.values(row.pityByBanner)) {
    if (pity.totalPulls > 0) {
      return false;
    }
  }
  return true;
}

async function pickFreeSuggestedDisplayName(
  db: ShoozDb
): Promise<string> {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const candidate = generateSuggestedDisplayName();
    const [existing] = await db
      .select({ id: players.id })
      .from(players)
      .where(sql`lower(${players.displayName}) = lower(${candidate})`)
      .limit(1);
    if (!existing) {
      return candidate;
    }
  }
  return `Striker_${randomUUID().replace(/-/g, "").slice(0, 6)}`;
}

async function loadGuestPreview(
  db: ShoozDb,
  rawGuestId: string | null | undefined
): Promise<GuestPreview | null> {
  if (!rawGuestId || !DEVICE_ID_PATTERN.test(rawGuestId)) {
    return null;
  }
  const guestId = rawGuestId.toLowerCase();
  const [playerRow] = await db
    .select({ id: players.id, userId: players.userId })
    .from(players)
    .where(eq(players.id, guestId))
    .limit(1);
  if (!playerRow || playerRow.userId !== null) {
    return null;
  }

  const [[matchRow], [walletRow]] = await Promise.all([
    db
      .select({ id: matches.id })
      .from(matches)
      .where(eq(matches.playerId, guestId))
      .limit(1),
    db
      .select()
      .from(wallets)
      .where(eq(wallets.playerId, guestId))
      .limit(1),
  ]);

  if (!matchRow && isUntouchedDefaultWallet(walletRow)) {
    return null;
  }

  const def = createDefaultWallet();
  // The same number of tickets as on the screen behind it, also before the present is saved.
  const withSeasonPresent = withChristmasPresent(
    { ...def, gachaTickets: walletRow?.gachaTickets ?? def.gachaTickets, paidMatchIds: walletRow?.paidMatchIds ?? [] },
    christmasSeasonAt(new Date())
  );
  return {
    shoozCoins: walletRow?.shoozCoins ?? def.shoozCoins,
    gachaTickets: withSeasonPresent.gachaTickets,
    jerseyShards: walletRow?.jerseyShards ?? def.jerseyShards,
    ownedSkinIds: walletRow ? [...walletRow.ownedSkinIds] : [...def.ownedSkinIds],
    equippedSkinId: walletRow?.equippedSkinId ?? def.equippedSkinId,
  };
}

export async function getSignedInAccountStatus(
  db: ShoozDb,
  userId: string,
  guestDeviceId: string | null | undefined
): Promise<{
  readonly status: Extract<AccountStatus, { readonly signedIn: true }>;
  readonly playerTag?: string;
}> {
  try {
    const [playerRow] = await db
      .select({
        id: players.id,
        displayName: players.displayName,
        displayNameChangedAt: players.displayNameChangedAt,
        lastSeenAt: players.lastSeenAt,
      })
      .from(players)
      .where(eq(players.userId, userId))
      .limit(1);

    if (!playerRow) {
      const [suggestedDisplayName, guest] = await Promise.all([
        pickFreeSuggestedDisplayName(db),
        loadGuestPreview(db, guestDeviceId),
      ]);
      return {
        status: {
          accountsEnabled: true,
          signedIn: true,
          setupNeeded: true,
          suggestedDisplayName,
          guest,
        },
      };
    }

    await touchPlayerLastSeenIfStale(db, playerRow.id, playerRow.lastSeenAt);

    let nextNameChangeAtIso: string | null = null;
    if (playerRow.displayNameChangedAt) {
      const nextMs =
        playerRow.displayNameChangedAt.getTime() + DISPLAY_NAME_CHANGE_COOLDOWN_MS;
      if (nextMs > Date.now()) {
        nextNameChangeAtIso = new Date(nextMs).toISOString();
      }
    }

    return {
      status: {
        accountsEnabled: true,
        signedIn: true,
        setupNeeded: false,
        displayName: playerRow.displayName,
        nextNameChangeAtIso,
      },
      playerTag: computePlayerTag(playerRow.id),
    };
  } catch (error) {
    mapAccountDbError("account status", error);
  }
}

export interface StartAccountParams {
  readonly userId: string;
  readonly choice: AccountStartChoice;
  readonly displayName: string;
  readonly guestId?: string | null;
}

export interface StartAccountTxHooks {
  /** Test-only hook invoked inside the transaction right before commit. */
  readonly beforeCommit?: () => void | Promise<void>;
}

export interface StartAccountDbResult {
  readonly choice: AccountStartChoice;
  readonly displayName: string;
  readonly playerId: string;
  readonly playerTag: string;
}

export async function startAccountInDb(
  db: ShoozDb,
  params: StartAccountParams,
  hooks?: StartAccountTxHooks
): Promise<StartAccountDbResult> {
  const { userId, choice } = params;
  if (choice !== "bring" && choice !== "fresh") {
    throw new TriviaServiceError(
      400,
      "INVALID_CHOICE",
      'choice must be "bring" or "fresh".'
    );
  }
  const displayName = validateDisplayName(params.displayName);

  let normalizedGuestId: string | null = null;
  if (choice === "bring") {
    if (
      typeof params.guestId !== "string" ||
      !DEVICE_ID_PATTERN.test(params.guestId)
    ) {
      throw new TriviaServiceError(
        400,
        "INVALID_CLIENT_ID",
        "A valid guest device UUID is required to bring device progress."
      );
    }
    normalizedGuestId = params.guestId.toLowerCase();
  }

  const lockTimeoutMs = DB_POOL_DEFAULTS.lockTimeoutMs;

  try {
    return await db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT set_config('lock_timeout', ${`${lockTimeoutMs}ms`}, true)`
      );

      // Lock order: user -> wallet advisory -> players. Serializes concurrent tabs for this user.
      const [lockedUser] = await tx
        .select({ id: authUsers.id })
        .from(authUsers)
        .where(eq(authUsers.id, userId))
        .for("update");
      if (!lockedUser) {
        throw new TriviaServiceError(
          401,
          "SIGN_IN_AGAIN",
          "Your session is no longer active. Please sign in again."
        );
      }

      const [existingPlayer] = await tx
        .select({
          id: players.id,
          displayName: players.displayName,
          displayNameChangedAt: players.displayNameChangedAt,
          movedAt: players.movedAt,
        })
        .from(players)
        .where(eq(players.userId, userId))
        .for("update");

      if (existingPlayer) {
        const sameInitialName =
          existingPlayer.displayNameChangedAt === null &&
          existingPlayer.displayName !== null &&
          existingPlayer.displayName.toLowerCase() === displayName.toLowerCase();

        if (
          choice === "bring" &&
          existingPlayer.movedAt !== null &&
          existingPlayer.id === normalizedGuestId &&
          sameInitialName
        ) {
          return {
            choice: "bring",
            displayName: existingPlayer.displayName!,
            playerId: existingPlayer.id,
            playerTag: computePlayerTag(existingPlayer.id),
          };
        }

        if (
          choice === "fresh" &&
          existingPlayer.movedAt === null &&
          sameInitialName
        ) {
          return {
            choice: "fresh",
            displayName: existingPlayer.displayName!,
            playerId: existingPlayer.id,
            playerTag: computePlayerTag(existingPlayer.id),
          };
        }

        throw new TriviaServiceError(
          409,
          "ACCOUNT_HAS_COLLECTION",
          "This account already has a collection."
        );
      }

      if (choice === "bring") {
        const [lockKeyHi, lockKeyLo] = walletAdvisoryLockKeys(normalizedGuestId!);
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(${lockKeyHi}::int, ${lockKeyLo}::int)`
        );

        const [guestPlayer] = await tx
          .select({ id: players.id, userId: players.userId })
          .from(players)
          .where(eq(players.id, normalizedGuestId!))
          .for("update");

        if (!guestPlayer) {
          throw new TriviaServiceError(
            404,
            "GUEST_NOT_FOUND",
            "No guest progress was found for this device."
          );
        }
        if (guestPlayer.userId !== null) {
          throw new TriviaServiceError(
            409,
            "GUEST_MOVED",
            "This device's progress has already been moved to an account."
          );
        }

        const [taken] = await tx
          .select({ id: players.id })
          .from(players)
          .where(sql`lower(${players.displayName}) = lower(${displayName})`)
          .limit(1);
        if (taken) {
          throw new TriviaServiceError(
            409,
            "NAME_TAKEN",
            "That display name is already taken."
          );
        }

        const updated = await tx
          .update(players)
          .set({
            userId,
            displayName,
            movedAt: new Date(),
            lastSeenAt: new Date(),
          })
          .where(and(eq(players.id, normalizedGuestId!), isNull(players.userId)))
          .returning({ id: players.id });
        if (updated.length === 0) {
          throw new TriviaServiceError(
            409,
            "GUEST_MOVED",
            "This device's progress has already been moved to an account."
          );
        }

        await hooks?.beforeCommit?.();

        return {
          choice: "bring",
          displayName,
          playerId: normalizedGuestId!,
          playerTag: computePlayerTag(normalizedGuestId!),
        };
      }

      // choice === "fresh"
      const [taken] = await tx
        .select({ id: players.id })
        .from(players)
        .where(sql`lower(${players.displayName}) = lower(${displayName})`)
        .limit(1);
      if (taken) {
        throw new TriviaServiceError(
          409,
          "NAME_TAKEN",
          "That display name is already taken."
        );
      }

      const newPlayerId = randomUUID().toLowerCase();
      await tx.insert(players).values({
        id: newPlayerId,
        userId,
        displayName,
        movedAt: null,
        lastSeenAt: new Date(),
      });

      await hooks?.beforeCommit?.();

      return {
        choice: "fresh",
        displayName,
        playerId: newPlayerId,
        playerTag: computePlayerTag(newPlayerId),
      };
    });
  } catch (error) {
    mapAccountDbError("account start", error);
  }
}

export async function changeDisplayNameInDb(
  db: ShoozDb,
  params: {
    readonly playerId: string;
    readonly userId: string;
    readonly displayName: string;
    readonly nowMs?: number;
  }
): Promise<{
  readonly displayName: string;
  readonly nextNameChangeAtIso: string;
}> {
  const displayName = validateDisplayName(params.displayName);
  const nowMs = params.nowMs ?? Date.now();
  const lockTimeoutMs = DB_POOL_DEFAULTS.lockTimeoutMs;

  try {
    return await db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT set_config('lock_timeout', ${`${lockTimeoutMs}ms`}, true)`
      );

      const [row] = await tx
        .select({
          id: players.id,
          displayName: players.displayName,
          displayNameChangedAt: players.displayNameChangedAt,
        })
        .from(players)
        .where(
          and(
            eq(players.id, params.playerId),
            eq(players.userId, params.userId)
          )
        )
        .for("update");

      if (!row) {
        throw new TriviaServiceError(
          401,
          "SIGN_IN_AGAIN",
          "Your session is no longer active. Please sign in again."
        );
      }

      if (row.displayName === displayName) {
        const nextAllowedMs = row.displayNameChangedAt
          ? Math.max(
              nowMs,
              row.displayNameChangedAt.getTime() + DISPLAY_NAME_CHANGE_COOLDOWN_MS
            )
          : nowMs;
        return {
          displayName: row.displayName,
          nextNameChangeAtIso: new Date(nextAllowedMs).toISOString(),
        };
      }

      if (row.displayNameChangedAt) {
        const nextAllowedMs =
          row.displayNameChangedAt.getTime() + DISPLAY_NAME_CHANGE_COOLDOWN_MS;
        if (nowMs < nextAllowedMs) {
          throw new TriviaServiceError(
            429,
            "NAME_CHANGE_TOO_SOON",
            "You can change your display name once every 30 days.",
            { nextChangeAtIso: new Date(nextAllowedMs).toISOString() }
          );
        }
      }

      const [taken] = await tx
        .select({ id: players.id })
        .from(players)
        .where(
          and(
            sql`lower(${players.displayName}) = lower(${displayName})`,
            ne(players.id, params.playerId)
          )
        )
        .limit(1);
      if (taken) {
        throw new TriviaServiceError(
          409,
          "NAME_TAKEN",
          "That display name is already taken."
        );
      }

      const nowDate = new Date(nowMs);
      await tx
        .update(players)
        .set({
          displayName,
          displayNameChangedAt: nowDate,
          lastSeenAt: nowDate,
        })
        .where(
          and(
            eq(players.id, params.playerId),
            eq(players.userId, params.userId)
          )
        );

      return {
        displayName,
        nextNameChangeAtIso: new Date(
          nowMs + DISPLAY_NAME_CHANGE_COOLDOWN_MS
        ).toISOString(),
      };
    });
  } catch (error) {
    mapAccountDbError("change display name", error);
  }
}

export interface DeleteAccountParams {
  readonly userId: string;
  readonly displayName?: unknown;
  readonly sentPlayerTag?: string | null;
}

export interface DeleteAccountTxHooks {
  /** Test-only hook invoked after acquiring locks and right before deleting rows. */
  readonly afterLockBeforeDelete?: () => void | Promise<void>;
}

export async function deleteAccountInDb(
  db: ShoozDb,
  params: DeleteAccountParams,
  hooks?: DeleteAccountTxHooks
): Promise<void> {
  const lockTimeoutMs = DB_POOL_DEFAULTS.lockTimeoutMs;

  try {
    await db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT set_config('lock_timeout', ${`${lockTimeoutMs}ms`}, true)`
      );

      // Lock order: user -> wallet advisory -> players -> missing_answer_reports/matches.
      const [lockedUser] = await tx
        .select({ id: authUsers.id })
        .from(authUsers)
        .where(eq(authUsers.id, params.userId))
        .for("update");
      if (!lockedUser) {
        throw new TriviaServiceError(
          401,
          "SIGN_IN_AGAIN",
          "Your session is no longer active. Please sign in again."
        );
      }

      const [playerRow] = await tx
        .select({
          id: players.id,
          displayName: players.displayName,
        })
        .from(players)
        .where(eq(players.userId, params.userId))
        .limit(1);

      if (playerRow) {
        if (
          params.sentPlayerTag &&
          params.sentPlayerTag !== computePlayerTag(playerRow.id)
        ) {
          throw new TriviaServiceError(
            409,
            "PLAYER_CHANGED",
            "The active player changed in another tab. Please reload."
          );
        }

        if (playerRow.displayName !== null) {
          const submitted =
            typeof params.displayName === "string"
              ? params.displayName.trim()
              : "";
          if (submitted.toLowerCase() !== playerRow.displayName.toLowerCase()) {
            throw new TriviaServiceError(
              400,
              "DISPLAY_NAME_MISMATCH",
              "Enter your current display name to confirm account deletion."
            );
          }
        }

        const [lockKeyHi, lockKeyLo] = walletAdvisoryLockKeys(playerRow.id);
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(${lockKeyHi}::int, ${lockKeyLo}::int)`
        );
        await tx
          .select({ id: players.id })
          .from(players)
          .where(eq(players.id, playerRow.id))
          .for("update");

        await hooks?.afterLockBeforeDelete?.();

        await tx.delete(missingAnswerReports).where(
          inArray(
            missingAnswerReports.matchId,
            tx
              .select({ id: matches.id })
              .from(matches)
              .where(eq(matches.playerId, playerRow.id))
          )
        );
      } else {
        await hooks?.afterLockBeforeDelete?.();
      }

      // Cascades to session, account, players, wallets, and matches.
      await tx.delete(authUsers).where(eq(authUsers.id, params.userId));
    });
  } catch (error) {
    mapAccountDbError("delete account", error);
  }
}
