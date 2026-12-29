import {
  bigserial,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { relations, sql, type InferInsertModel, type InferSelectModel } from "drizzle-orm";
import type { GameMode, GoalTier } from "@/contracts/game";
import type { RankedDivision } from "@/contracts/leaderboard";
import { LEADERBOARD_RULES } from "../contracts/leaderboards";
import type { PityState } from "@/contracts/skins";
import type { PromptCategory, TriviaPromptContext } from "@/contracts/trivia";
import type { StoredServerMatch } from "@/server/trivia/serverTriviaService";
import type { StoredWalletRequest } from "@/server/wallet/walletStore";

/**
 * Curated football trivia prompts (PRD §4, §8).
 * Server-authoritative: never expose joined answers or rarity tiers before lock-in.
 */
export const prompts = pgTable(
  "prompts",
  {
    id: text("id").primaryKey(),
    questionText: text("question_text").notNull(),
    cutoffNote: text("cutoff_note").notNull(),
    category: text("category").$type<PromptCategory>().notNull(),
    answerEntityType: text("answer_entity_type").$type<PromptCategory>().notNull(),
    modePools: text("mode_pools").array().$type<GameMode[]>().notNull(),
    /** Gender and years the prompt covers. Alias rules need them. */
    context: jsonb("context").$type<TriviaPromptContext>(),
    festivePool: boolean("festive_pool").notNull().default(false),
    scheduledDate: text("scheduled_date"),
    sourceNote: text("source_note").notNull(),
    verifiedAt: text("verified_at").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("prompts_category_idx").on(table.category),
    index("prompts_scheduled_date_idx").on(table.scheduledDate),
  ]
);

/**
 * Fixed editorial rarity answers for each trivia prompt.
 * Server-authoritative only — indexed by prompt_id and normalized_canonical
 * for O(log N) lookup and community pick-rate updates.
 */
export const promptAnswers = pgTable(
  "prompt_answers",
  {
    id: text("id").primaryKey(),
    promptId: text("prompt_id")
      .notNull()
      .references(() => prompts.id, { onDelete: "cascade" }),
    canonicalName: text("canonical_name").notNull(),
    normalizedCanonical: text("normalized_canonical").notNull(),
    aliases: text("aliases").array().notNull(),
    rarityTier: text("rarity_tier").$type<GoalTier>().notNull(),
    basePoints: integer("base_points").notNull(),
    hintCountry: text("hint_country"),
    hintEra: text("hint_era"),
    pickCount: integer("pick_count").default(0).notNull(),
  },
  (table) => [
    index("prompt_answers_prompt_id_idx").on(table.promptId),
    index("prompt_answers_normalized_canonical_idx").on(table.normalizedCanonical),
    uniqueIndex("prompt_answers_prompt_canonical_uq").on(
      table.promptId,
      table.normalizedCanonical
    ),
  ]
);

/**
 * Client-safe autocomplete entity catalog (players, clubs, managers, countries, stadiums, etc.).
 * Contains zero prompt mappings or rarity scores.
 */
export const entities = pgTable(
  "entities",
  {
    id: text("id").primaryKey(),
    canonicalName: text("canonical_name").notNull(),
    normalizedCanonical: text("normalized_canonical").notNull(),
    aliases: text("aliases").array().notNull(),
    subtitle: text("subtitle"),
    category: text("category").$type<PromptCategory>().notNull(),
  },
  (table) => [
    index("entities_normalized_canonical_idx").on(table.normalizedCanonical),
    index("entities_category_idx").on(table.category),
    uniqueIndex("entities_category_canonical_uq").on(
      table.category,
      table.normalizedCanonical
    ),
  ]
);

/**
 * Better Auth user table (PB10 D10: only email and timestamps are meaningful;
 * name is stored blank and image is stored null).
 */
export const authUsers = pgTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").default(false).notNull(),
  image: text("image"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

/**
 * Better Auth session table (DB-backed, 30-day sliding expiry, no IP or user-agent stored).
 */
export const authSessions = pgTable(
  "session",
  {
    id: text("id").primaryKey(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    token: text("token").notNull().unique(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => authUsers.id, { onDelete: "cascade" }),
  },
  (table) => [index("session_user_id_idx").on(table.userId)]
);

/**
 * Better Auth OAuth provider links (Google `sub` only; provider tokens are blanked by hooks).
 */
export const authAccounts = pgTable(
  "account",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => authUsers.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", {
      withTimezone: true,
    }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", {
      withTimezone: true,
    }),
    scope: text("scope"),
    password: text("password"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("account_user_id_idx").on(table.userId),
    uniqueIndex("account_provider_account_uq").on(
      table.providerId,
      table.accountId
    ),
  ]
);

/**
 * Better Auth short-lived OAuth PKCE/state verification rows.
 */
export const authVerifications = pgTable(
  "verification",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [index("verification_identifier_idx").on(table.identifier)]
);

/**
 * Player identity anchor. For a guest, `id` is the lower-case device UUID and `user_id` is NULL.
 * Accounts link via `user_id` (unique, ON DELETE CASCADE) so moving a guest is one row update.
 */
export const players = pgTable(
  "players",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .unique()
      .references(() => authUsers.id, { onDelete: "cascade" }),
    displayName: text("display_name"),
    displayNameChangedAt: timestamp("display_name_changed_at", {
      withTimezone: true,
    }),
    movedAt: timestamp("moved_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("players_last_seen_at_idx").on(table.lastSeenAt),
    uniqueIndex("players_display_name_lower_uq")
      .on(sql`lower(${table.displayName})`)
      .where(sql`${table.displayName} IS NOT NULL`),
  ]
);

/**
 * Server-authoritative player wallet, skin collection, gacha pity, and idempotency history.
 */
export const wallets = pgTable(
  "wallets",
  {
    playerId: text("player_id")
      .primaryKey()
      .references(() => players.id, { onDelete: "cascade" }),
    shoozCoins: integer("shooz_coins").notNull(),
    gachaTickets: integer("gacha_tickets").notNull(),
    jerseyShards: integer("jersey_shards").notNull(),
    equippedSkinId: text("equipped_skin_id").notNull(),
    ownedSkinIds: jsonb("owned_skin_ids").$type<readonly string[]>().notNull(),
    pityByBanner: jsonb("pity_by_banner")
      .$type<Readonly<Record<string, PityState>>>()
      .notNull(),
    paidMatchIds: jsonb("paid_match_ids").$type<readonly string[]>().notNull(),
    recentRequests: jsonb("recent_requests")
      .$type<readonly StoredWalletRequest[]>()
      .notNull(),
    importedLegacy: boolean("imported_legacy").default(false).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    check("wallets_shooz_coins_non_negative", sql`${table.shoozCoins} >= 0`),
    check("wallets_gacha_tickets_non_negative", sql`${table.gachaTickets} >= 0`),
    check("wallets_jersey_shards_non_negative", sql`${table.jerseyShards} >= 0`),
  ]
);

/**
 * Server-authoritative 7-prompt match sessions.
 * Query/sort columns are derived from `state` through a single builder; player identity
 * lives exclusively in `player_id` (FK to players.id) and is never read from `state`.
 */
export const matches = pgTable(
  "matches",
  {
    id: text("id").primaryKey(),
    playerId: text("player_id").references(() => players.id, {
      onDelete: "cascade",
    }),
    seq: bigserial("seq", { mode: "number" }).notNull(),
    mode: text("mode").$type<GameMode>().notNull(),
    dailyDateUtc: text("daily_date_utc"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    lastActivityAt: timestamp("last_activity_at", { withTimezone: true }).notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    baseScore: integer("base_score").default(0).notNull(),
    totalScore: integer("total_score").default(0).notNull(),
    leftEarly: boolean("left_early").default(false).notNull(),
    coinsPending: boolean("coins_pending").default(false).notNull(),
    allPromptsAnswered: boolean("all_prompts_answered").default(false).notNull(),
    /** Set when the match is finished and an answer was submitted; without it a Daily has no place on the board. */
    correctCount: integer("correct_count"),
    rankedWeek: text("ranked_week"),
    rankedRatingBefore: integer("ranked_rating_before"),
    rankedRatingAfter: integer("ranked_rating_after"),
    state: jsonb("state").$type<StoredServerMatch>().notNull(),
  },
  (table) => [
    uniqueIndex("matches_daily_player_date_uq")
      .on(table.playerId, table.dailyDateUtc)
      .where(sql`${table.mode} = 'daily' AND ${table.playerId} IS NOT NULL`),
    uniqueIndex("matches_ranked_open_player_uq")
      .on(table.playerId)
      .where(
        sql`${table.mode} = 'ranked' AND ${table.completedAt} IS NULL AND ${table.rankedWeek} IS NOT NULL`
      ),
    index("matches_ranked_week_player_idx")
      .on(table.rankedWeek, table.playerId, table.baseScore)
      .where(sql`${table.mode} = 'ranked' AND ${table.rankedWeek} IS NOT NULL`),
    // Leading player_id column covers FK cascades and recent-prompt lookups.
    index("matches_player_mode_started_idx").on(
      table.playerId,
      table.mode,
      table.startedAt,
      table.seq
    ),
    index("matches_player_completed_idx")
      .on(table.playerId, table.completedAt)
      .where(sql`${table.completedAt} IS NOT NULL AND ${table.leftEarly} = false`),
    index("matches_player_coins_pending_idx")
      .on(table.playerId)
      .where(sql`${table.coinsPending} = true`),
    index("matches_player_played_unfinished_idx")
      .on(table.playerId)
      .where(
        sql`${table.completedAt} IS NULL AND ${table.allPromptsAnswered} = true`
      ),
    index("matches_unfinished_last_activity_idx")
      .on(table.lastActivityAt)
      .where(
        sql`${table.completedAt} IS NULL AND ${table.allPromptsAnswered} = false`
      ),
    index("matches_mode_completed_score_idx").on(
      table.mode,
      table.completedAt,
      table.totalScore
    ),
    // Exactly the order of the Daily leaderboard.
    index("matches_daily_board_idx")
      .on(
        table.dailyDateUtc,
        table.baseScore.desc(),
        table.correctCount.desc(),
        table.completedAt,
        table.playerId
      )
      .where(sql`${table.mode} = 'daily' AND ${table.correctCount} IS NOT NULL`),
  ]
);

/**
 * Server-authoritative Ranked ladder rating and division per account player.
 * Deleted automatically when the player/account is deleted.
 */
export const rankedPlayers = pgTable(
  "ranked_players",
  {
    playerId: text("player_id")
      .primaryKey()
      .references(() => players.id, { onDelete: "cascade" }),
    rating: integer("rating").default(0).notNull(),
    division: text("division").$type<RankedDivision>().default("sunday_league").notNull(),
    bestDivision: text("best_division")
      .$type<RankedDivision>()
      .default("sunday_league")
      .notNull(),
    matchesFinished: integer("matches_finished").default(0).notNull(),
    /** When the last match changed the rating. */
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    check("ranked_players_rating_non_negative", sql`${table.rating} >= 0`),
    // Exactly the order and the players of the Global leaderboard.
    index("ranked_players_board_idx")
      .on(table.rating.desc(), table.updatedAt, table.playerId)
      .where(sql`${table.matchesFinished} >= ${sql.raw(String(LEADERBOARD_RULES.globalMinMatches))}`),
  ]
);

/**
 * One row per player and Ranked week, written together with every finished match,
 * so the weekly leaderboard never adds up single matches.
 */
export const rankedWeeks = pgTable(
  "ranked_weeks",
  {
    weekId: text("week_id").notNull(),
    playerId: text("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    weeklyScore: integer("weekly_score").notNull(),
    bestScore: integer("best_score").notNull(),
    /** With at least one answer: only those count for the reward. */
    matchesFinished: integer("matches_finished").notNull(),
    /** After the last match of this week. */
    division: text("division").$type<RankedDivision>().notNull(),
    /** When `weeklyScore` became what it is. */
    reachedAt: timestamp("reached_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({ name: "ranked_weeks_pk", columns: [table.playerId, table.weekId] }),
    // Exactly the order of the weekly leaderboard.
    index("ranked_weeks_board_idx").on(
      table.weekId,
      table.weeklyScore.desc(),
      table.bestScore.desc(),
      table.reachedAt,
      table.playerId
    ),
  ]
);

/** A Ranked week whose places are final. One row stops it from ever being closed again. */
export const rankedClosedWeeks = pgTable("ranked_closed_weeks", {
  weekId: text("week_id").primaryKey(),
  players: integer("players").notNull(),
  closedAt: timestamp("closed_at", { withTimezone: true }).defaultNow().notNull(),
});

/** Archive of a closed week: place, reward and badge of every player in it. */
export const rankedWeekResults = pgTable(
  "ranked_week_results",
  {
    weekId: text("week_id")
      .notNull()
      .references(() => rankedClosedWeeks.weekId),
    playerId: text("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    place: integer("place").notNull(),
    weeklyScore: integer("weekly_score").notNull(),
    /** With at least one answer: only those count for the reward. */
    matchesFinished: integer("matches_finished").notNull(),
    division: text("division").$type<RankedDivision>().notNull(),
    /** 0 without a reward. More than 0 is also the badge of the division. */
    tickets: integer("tickets").notNull(),
    paidAt: timestamp("paid_at", { withTimezone: true }),
    seenAt: timestamp("seen_at", { withTimezone: true }),
  },
  (table) => [
    primaryKey({ name: "ranked_week_results_pk", columns: [table.playerId, table.weekId] }),
    uniqueIndex("ranked_week_results_place_uq").on(table.weekId, table.place),
    index("ranked_week_results_unpaid_idx")
      .on(table.playerId, table.weekId)
      .where(sql`${table.tickets} > 0 AND ${table.paidAt} IS NULL`),
  ]
);

/**
 * Live community pick counts per (prompt_id, normalized_canonical).
 * Holds no player identity and survives account deletion.
 */
export const answerPickCounts = pgTable(
  "answer_pick_counts",
  {
    promptId: text("prompt_id").notNull(),
    normalizedCanonical: text("normalized_canonical").notNull(),
    count: integer("count").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({
      name: "answer_pick_counts_pk",
      columns: [table.promptId, table.normalizedCanonical],
    }),
    check("answer_pick_counts_count_non_negative", sql`${table.count} >= 0`),
  ]
);

/**
 * Post-match community reports for missing valid football trivia answers.
 */
export const missingAnswerReports = pgTable(
  "missing_answer_reports",
  {
    id: text("id").primaryKey(),
    matchId: text("match_id").notNull(),
    promptId: text("prompt_id").notNull(),
    submittedAnswer: text("submitted_answer").notNull(),
    note: text("note").default("").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("missing_answer_reports_match_id_idx").on(table.matchId),
    index("missing_answer_reports_prompt_id_idx").on(table.promptId),
  ]
);

export const promptsRelations = relations(prompts, ({ many }) => ({
  answers: many(promptAnswers),
}));

export const promptAnswersRelations = relations(promptAnswers, ({ one }) => ({
  prompt: one(prompts, {
    fields: [promptAnswers.promptId],
    references: [prompts.id],
  }),
}));

export const authUsersRelations = relations(authUsers, ({ one, many }) => ({
  player: one(players, {
    fields: [authUsers.id],
    references: [players.userId],
  }),
  sessions: many(authSessions),
  accounts: many(authAccounts),
}));

export const authSessionsRelations = relations(authSessions, ({ one }) => ({
  user: one(authUsers, {
    fields: [authSessions.userId],
    references: [authUsers.id],
  }),
}));

export const authAccountsRelations = relations(authAccounts, ({ one }) => ({
  user: one(authUsers, {
    fields: [authAccounts.userId],
    references: [authUsers.id],
  }),
}));

export const playersRelations = relations(players, ({ one, many }) => ({
  user: one(authUsers, {
    fields: [players.userId],
    references: [authUsers.id],
  }),
  wallet: one(wallets, {
    fields: [players.id],
    references: [wallets.playerId],
  }),
  rankedPlayer: one(rankedPlayers, {
    fields: [players.id],
    references: [rankedPlayers.playerId],
  }),
  matches: many(matches),
}));

export const rankedPlayersRelations = relations(rankedPlayers, ({ one }) => ({
  player: one(players, {
    fields: [rankedPlayers.playerId],
    references: [players.id],
  }),
}));

export const walletsRelations = relations(wallets, ({ one }) => ({
  player: one(players, {
    fields: [wallets.playerId],
    references: [players.id],
  }),
}));

export const matchesRelations = relations(matches, ({ one }) => ({
  player: one(players, {
    fields: [matches.playerId],
    references: [players.id],
  }),
}));

export type PromptRow = InferSelectModel<typeof prompts>;
export type NewPromptRow = InferInsertModel<typeof prompts>;
export type PromptAnswerRow = InferSelectModel<typeof promptAnswers>;
export type NewPromptAnswerRow = InferInsertModel<typeof promptAnswers>;
export type EntityRow = InferSelectModel<typeof entities>;
export type NewEntityRow = InferInsertModel<typeof entities>;
export type AuthUserRow = InferSelectModel<typeof authUsers>;
export type NewAuthUserRow = InferInsertModel<typeof authUsers>;
export type AuthSessionRow = InferSelectModel<typeof authSessions>;
export type NewAuthSessionRow = InferInsertModel<typeof authSessions>;
export type AuthAccountRow = InferSelectModel<typeof authAccounts>;
export type NewAuthAccountRow = InferInsertModel<typeof authAccounts>;
export type AuthVerificationRow = InferSelectModel<typeof authVerifications>;
export type NewAuthVerificationRow = InferInsertModel<typeof authVerifications>;
export type PlayerRow = InferSelectModel<typeof players>;
export type NewPlayerRow = InferInsertModel<typeof players>;
export type WalletRow = InferSelectModel<typeof wallets>;
export type NewWalletRow = InferInsertModel<typeof wallets>;
export type MatchRow = InferSelectModel<typeof matches>;
export type NewMatchRow = InferInsertModel<typeof matches>;
export type RankedPlayerRow = InferSelectModel<typeof rankedPlayers>;
export type NewRankedPlayerRow = InferInsertModel<typeof rankedPlayers>;
export type RankedWeekRow = InferSelectModel<typeof rankedWeeks>;
export type AnswerPickCountRow = InferSelectModel<typeof answerPickCounts>;
export type NewAnswerPickCountRow = InferInsertModel<typeof answerPickCounts>;
export type MissingAnswerReportRow = InferSelectModel<typeof missingAnswerReports>;
export type NewMissingAnswerReportRow = InferInsertModel<
  typeof missingAnswerReports
>;
