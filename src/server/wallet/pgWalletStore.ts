import { createHash } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import {
  DB_POOL_DEFAULTS,
  getDb,
  getPgErrorCode,
  logDbError,
  players,
  wallets,
  type FootballKrillionDb,
  type WalletRow,
} from "@/db";
import { TriviaServiceError, isTriviaServiceError } from "./serviceError";
import {
  cloneWallet,
  isValidStoredWallet,
  type StoredWallet,
  type WalletStore,
  type WalletUpdateResult,
} from "./walletStore";

const PG_LOCK_NOT_AVAILABLE = "55P03";

export interface CreatePgWalletStoreOptions {
  readonly db?: FootballKrillionDb;
  readonly lockTimeoutMs?: number;
}

function walletAdvisoryLockKeys(playerId: string): readonly [number, number] {
  const digest = createHash("sha256")
    .update(`fk:wallet:${playerId}`)
    .digest();
  return [digest.readInt32BE(0), digest.readInt32BE(4)];
}

function rowToStoredWallet(row: WalletRow): StoredWallet {
  const candidate: unknown = {
    krillCoins: row.krillCoins,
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

  function requireDb(): FootballKrillionDb {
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
      try {
        const db = requireDb();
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
      mutator: (current: StoredWallet | null) => WalletUpdateResult<T>
    ): Promise<T> {
      const playerId = deviceId.toLowerCase();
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

          await tx
            .insert(players)
            .values({ id: playerId })
            .onConflictDoUpdate({
              target: players.id,
              set: { lastSeenAt: sql`now()` },
            });

          await tx
            .insert(wallets)
            .values({
              playerId,
              krillCoins: outcome.wallet.krillCoins,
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
                krillCoins: outcome.wallet.krillCoins,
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
