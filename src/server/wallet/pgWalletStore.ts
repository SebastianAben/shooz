import { and, eq, isNull, sql } from "drizzle-orm";
import {
  DB_POOL_DEFAULTS,
  getDb,
  getPgErrorCode,
  logDbError,
  players,
  wallets,
  type ShoozDb,
  type WalletRow,
} from "@/db";
import {
  getActiveAccountGuard,
  getActiveGuestGuardPlayerId,
  walletAdvisoryLockKeys,
} from "@/server/identity";
import { TriviaServiceError, isTriviaServiceError } from "./serviceError";
import {
  cloneWallet,
  isValidStoredWallet,
  type StoredWallet,
  type UpdateWalletOptions,
  type WalletStore,
  type WalletUpdateResult,
} from "./walletStore";

const PG_LOCK_NOT_AVAILABLE = "55P03";

export interface CreatePgWalletStoreOptions {
  readonly db?: ShoozDb;
  readonly lockTimeoutMs?: number;
}

function accountGoneError(): TriviaServiceError {
  return new TriviaServiceError(
    401,
    "SIGN_IN_AGAIN",
    "Your session is no longer active. Please sign in again."
  );
}

function rowToStoredWallet(row: WalletRow): StoredWallet {
  const candidate: unknown = {
    shoozCoins: row.shoozCoins,
    gachaTickets: row.gachaTickets,
    jerseyShards: row.jerseyShards,
    ownedSkinIds: row.ownedSkinIds,
    equippedSkinId: row.equippedSkinId,
    pityByBanner: row.pityByBanner,
    importedLegacy: row.importedLegacy,
    paidMatchIds: row.paidMatchIds,
    recentRequests: row.recentRequests,
  };
  if (!isValidStoredWallet(candidate)) {
    throw new TriviaServiceError(
      503,
      "WALLET_UNAVAILABLE",
      "Wallet storage contains invalid wallet data."
    );
  }
  return cloneWallet(candidate);
}

function mapPgWalletError(error: unknown): never {
  if (isTriviaServiceError(error)) {
    throw error;
  }
  if (getPgErrorCode(error) === PG_LOCK_NOT_AVAILABLE) {
    throw new TriviaServiceError(
      409,
      "WALLET_BUSY",
      "Wallet is busy. Please try again."
    );
  }
  logDbError("wallet storage", error);
  throw new TriviaServiceError(
    503,
    "WALLET_UNAVAILABLE",
    "Wallet storage is temporarily unavailable."
  );
}

export function createPgWalletStore(
  options: CreatePgWalletStoreOptions = {}
): WalletStore {
  const lockTimeoutMs = Math.max(
    1,
    Math.floor(options.lockTimeoutMs ?? DB_POOL_DEFAULTS.lockTimeoutMs)
  );

  function requireDb(): ShoozDb {
    const db = options.db ?? getDb();
    if (!db) {
      throw new TriviaServiceError(
        503,
        "WALLET_UNAVAILABLE",
        "Wallet storage is temporarily unavailable."
      );
    }
    return db;
  }

  return {
    async getWallet(deviceId: string): Promise<StoredWallet | null> {
      const playerId = deviceId.toLowerCase();
      const enforceGuestUnclaimed = getActiveGuestGuardPlayerId() === playerId;
      const accountGuard = getActiveAccountGuard();
      const enforceAccountOwned =
        accountGuard !== null && accountGuard.playerId === playerId;
      try {
        const db = requireDb();
        if (enforceAccountOwned) {
          const [joined] = await db
            .select({
              userId: players.userId,
              wallet: wallets,
            })
            .from(players)
            .leftJoin(wallets, eq(wallets.playerId, players.id))
            .where(eq(players.id, playerId))
            .limit(1);
          if (!joined || joined.userId !== accountGuard.userId) {
            throw accountGoneError();
          }
          return joined.wallet ? rowToStoredWallet(joined.wallet) : null;
        }
        if (enforceGuestUnclaimed) {
          const [joined] = await db
            .select({
              userId: players.userId,
              wallet: wallets,
            })
            .from(players)
            .leftJoin(wallets, eq(wallets.playerId, players.id))
            .where(eq(players.id, playerId))
            .limit(1);
          if (joined && joined.userId !== null) {
            throw new TriviaServiceError(
              409,
              "GUEST_MOVED",
              "This device's progress has been moved to an account. Please sign in or start a new guest session."
            );
          }
          return joined?.wallet ? rowToStoredWallet(joined.wallet) : null;
        }
        const [row] = await db
          .select()
          .from(wallets)
          .where(eq(wallets.playerId, playerId))
          .limit(1);
        return row ? rowToStoredWallet(row) : null;
      } catch (error) {
        mapPgWalletError(error);
      }
    },

    async updateWallet<T>(
      deviceId: string,
      mutator: (current: StoredWallet | null) => WalletUpdateResult<T>,
      { existingPlayerOnly = false }: UpdateWalletOptions = {}
    ): Promise<T> {
      const playerId = deviceId.toLowerCase();
      const enforceGuestUnclaimed = getActiveGuestGuardPlayerId() === playerId;
      const accountGuard = getActiveAccountGuard();
      const enforceAccountOwned =
        accountGuard !== null && accountGuard.playerId === playerId;
      const [lockKeyHi, lockKeyLo] = walletAdvisoryLockKeys(playerId);

      try {
        const db = requireDb();
        return await db.transaction(async (tx) => {
          await tx.execute(
            sql`SELECT set_config('lock_timeout', ${`${lockTimeoutMs}ms`}, true)`
          );
          // Advisory lock works even before a players or wallets row exists.
          await tx.execute(
            sql`SELECT pg_advisory_xact_lock(${lockKeyHi}::int, ${lockKeyLo}::int)`
          );

          if (enforceAccountOwned) {
            const [lockedPlayer] = await tx
              .select({ userId: players.userId })
              .from(players)
              .where(eq(players.id, playerId))
              .for("update");
            if (!lockedPlayer || lockedPlayer.userId !== accountGuard.userId) {
              throw accountGoneError();
            }
          } else if (enforceGuestUnclaimed) {
            const [lockedPlayer] = await tx
              .select({ userId: players.userId })
              .from(players)
              .where(eq(players.id, playerId))
              .for("update");
            if (lockedPlayer && lockedPlayer.userId !== null) {
              throw new TriviaServiceError(
                409,
                "GUEST_MOVED",
                "This device's progress has been moved to an account. Please sign in or start a new guest session."
              );
            }
          }

          if (existingPlayerOnly) {
            const [lockedPlayer] = await tx
              .select({ id: players.id })
              .from(players)
              .where(eq(players.id, playerId))
              .for("update");
            if (!lockedPlayer) throw accountGoneError();
          }

          const [row] = await tx
            .select()
            .from(wallets)
            .where(eq(wallets.playerId, playerId))
            .limit(1);
          const current = row ? rowToStoredWallet(row) : null;

          const outcome = mutator(current);
          if (outcome.changed === false) {
            return outcome.value;
          }

          if (!isValidStoredWallet(outcome.wallet)) {
            throw new TriviaServiceError(
              503,
              "WALLET_UNAVAILABLE",
              "Wallet update produced invalid wallet data."
            );
          }

          if (enforceAccountOwned) {
            // Never upsert an account's player row: a concurrent deletion must not be undone.
            const touched = await tx
              .update(players)
              .set({ lastSeenAt: sql`now()` })
              .where(
                and(
                  eq(players.id, playerId),
                  eq(players.userId, accountGuard.userId)
                )
              )
              .returning({ id: players.id });
            if (touched.length === 0) {
              throw accountGoneError();
            }
          } else if (enforceGuestUnclaimed) {
            const upserted = await tx
              .insert(players)
              .values({ id: playerId })
              .onConflictDoUpdate({
                target: players.id,
                set: { lastSeenAt: sql`now()` },
                setWhere: isNull(players.userId),
              })
              .returning({ id: players.id });
            if (upserted.length === 0) {
              throw new TriviaServiceError(
                409,
                "GUEST_MOVED",
                "This device's progress has been moved to an account. Please sign in or start a new guest session."
              );
            }
          } else {
            await tx
              .insert(players)
              .values({ id: playerId })
              .onConflictDoUpdate({
                target: players.id,
                set: { lastSeenAt: sql`now()` },
              });
          }

          await tx
            .insert(wallets)
            .values({
              playerId,
              shoozCoins: outcome.wallet.shoozCoins,
              gachaTickets: outcome.wallet.gachaTickets,
              jerseyShards: outcome.wallet.jerseyShards,
              equippedSkinId: outcome.wallet.equippedSkinId,
              ownedSkinIds: [...outcome.wallet.ownedSkinIds],
              pityByBanner: outcome.wallet.pityByBanner,
              paidMatchIds: [...outcome.wallet.paidMatchIds],
              recentRequests: [...outcome.wallet.recentRequests],
              importedLegacy: outcome.wallet.importedLegacy,
              updatedAt: new Date(),
            })
            .onConflictDoUpdate({
              target: wallets.playerId,
              set: {
                shoozCoins: outcome.wallet.shoozCoins,
                gachaTickets: outcome.wallet.gachaTickets,
                jerseyShards: outcome.wallet.jerseyShards,
                equippedSkinId: outcome.wallet.equippedSkinId,
                ownedSkinIds: [...outcome.wallet.ownedSkinIds],
                pityByBanner: outcome.wallet.pityByBanner,
                paidMatchIds: [...outcome.wallet.paidMatchIds],
                recentRequests: [...outcome.wallet.recentRequests],
                importedLegacy: outcome.wallet.importedLegacy,
                updatedAt: sql`now()`,
              },
            });

          return outcome.value;
        });
      } catch (error) {
        mapPgWalletError(error);
      }
    },
  };
}
