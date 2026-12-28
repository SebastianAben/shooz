CREATE TABLE "answer_pick_counts" (
	"prompt_id" text NOT NULL,
	"normalized_canonical" text NOT NULL,
	"count" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "answer_pick_counts_pk" PRIMARY KEY("prompt_id","normalized_canonical"),
	CONSTRAINT "answer_pick_counts_count_non_negative" CHECK ("answer_pick_counts"."count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "entities" (
	"id" text PRIMARY KEY NOT NULL,
	"canonical_name" text NOT NULL,
	"normalized_canonical" text NOT NULL,
	"aliases" text[] NOT NULL,
	"subtitle" text,
	"category" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "matches" (
	"id" text PRIMARY KEY NOT NULL,
	"player_id" text,
	"seq" bigserial NOT NULL,
	"mode" text NOT NULL,
	"daily_date_utc" text,
	"started_at" timestamp with time zone NOT NULL,
	"last_activity_at" timestamp with time zone NOT NULL,
	"completed_at" timestamp with time zone,
	"base_score" integer DEFAULT 0 NOT NULL,
	"total_score" integer DEFAULT 0 NOT NULL,
	"left_early" boolean DEFAULT false NOT NULL,
	"coins_pending" boolean DEFAULT false NOT NULL,
	"all_prompts_answered" boolean DEFAULT false NOT NULL,
	"state" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "missing_answer_reports" (
	"id" text PRIMARY KEY NOT NULL,
	"match_id" text NOT NULL,
	"prompt_id" text NOT NULL,
	"submitted_answer" text NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "players" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "prompt_answers" (
	"id" text PRIMARY KEY NOT NULL,
	"prompt_id" text NOT NULL,
	"canonical_name" text NOT NULL,
	"normalized_canonical" text NOT NULL,
	"aliases" text[] NOT NULL,
	"rarity_tier" text NOT NULL,
	"base_points" integer NOT NULL,
	"hint_country" text,
	"hint_era" text,
	"pick_count" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "prompts" (
	"id" text PRIMARY KEY NOT NULL,
	"question_text" text NOT NULL,
	"cutoff_note" text NOT NULL,
	"category" text NOT NULL,
	"answer_entity_type" text NOT NULL,
	"mode_pools" text[] NOT NULL,
	"context" jsonb,
	"festive_pool" boolean DEFAULT false NOT NULL,
	"scheduled_date" text,
	"source_note" text NOT NULL,
	"verified_at" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "wallets" (
	"player_id" text PRIMARY KEY NOT NULL,
	"krill_coins" integer NOT NULL,
	"gacha_tickets" integer NOT NULL,
	"jersey_shards" integer NOT NULL,
	"equipped_skin_id" text NOT NULL,
	"owned_skin_ids" jsonb NOT NULL,
	"pity_by_banner" jsonb NOT NULL,
	"paid_match_ids" jsonb NOT NULL,
	"recent_requests" jsonb NOT NULL,
	"imported_legacy" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "wallets_krill_coins_non_negative" CHECK ("wallets"."krill_coins" >= 0),
	CONSTRAINT "wallets_gacha_tickets_non_negative" CHECK ("wallets"."gacha_tickets" >= 0),
	CONSTRAINT "wallets_jersey_shards_non_negative" CHECK ("wallets"."jersey_shards" >= 0)
);
--> statement-breakpoint
ALTER TABLE "matches" ADD CONSTRAINT "matches_player_id_players_id_fk" FOREIGN KEY ("player_id") REFERENCES "public"."players"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prompt_answers" ADD CONSTRAINT "prompt_answers_prompt_id_prompts_id_fk" FOREIGN KEY ("prompt_id") REFERENCES "public"."prompts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wallets" ADD CONSTRAINT "wallets_player_id_players_id_fk" FOREIGN KEY ("player_id") REFERENCES "public"."players"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "entities_normalized_canonical_idx" ON "entities" USING btree ("normalized_canonical");--> statement-breakpoint
CREATE INDEX "entities_category_idx" ON "entities" USING btree ("category");--> statement-breakpoint
CREATE UNIQUE INDEX "entities_category_canonical_uq" ON "entities" USING btree ("category","normalized_canonical");--> statement-breakpoint
CREATE UNIQUE INDEX "matches_daily_player_date_uq" ON "matches" USING btree ("player_id","daily_date_utc") WHERE "matches"."mode" = 'daily' AND "matches"."player_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "matches_player_mode_started_idx" ON "matches" USING btree ("player_id","mode","started_at","seq");--> statement-breakpoint
CREATE INDEX "matches_player_completed_idx" ON "matches" USING btree ("player_id","completed_at") WHERE "matches"."completed_at" IS NOT NULL AND "matches"."left_early" = false;--> statement-breakpoint
CREATE INDEX "matches_player_coins_pending_idx" ON "matches" USING btree ("player_id") WHERE "matches"."coins_pending" = true;--> statement-breakpoint
CREATE INDEX "matches_player_played_unfinished_idx" ON "matches" USING btree ("player_id") WHERE "matches"."completed_at" IS NULL AND "matches"."all_prompts_answered" = true;--> statement-breakpoint
CREATE INDEX "matches_unfinished_last_activity_idx" ON "matches" USING btree ("last_activity_at") WHERE "matches"."completed_at" IS NULL AND "matches"."all_prompts_answered" = false;--> statement-breakpoint
CREATE INDEX "matches_mode_completed_score_idx" ON "matches" USING btree ("mode","completed_at","total_score");--> statement-breakpoint
CREATE INDEX "matches_daily_date_score_idx" ON "matches" USING btree ("daily_date_utc","base_score") WHERE "matches"."mode" = 'daily' AND "matches"."completed_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "missing_answer_reports_match_id_idx" ON "missing_answer_reports" USING btree ("match_id");--> statement-breakpoint
CREATE INDEX "missing_answer_reports_prompt_id_idx" ON "missing_answer_reports" USING btree ("prompt_id");--> statement-breakpoint
CREATE INDEX "players_last_seen_at_idx" ON "players" USING btree ("last_seen_at");--> statement-breakpoint
CREATE INDEX "prompt_answers_prompt_id_idx" ON "prompt_answers" USING btree ("prompt_id");--> statement-breakpoint
CREATE INDEX "prompt_answers_normalized_canonical_idx" ON "prompt_answers" USING btree ("normalized_canonical");--> statement-breakpoint
CREATE UNIQUE INDEX "prompt_answers_prompt_canonical_uq" ON "prompt_answers" USING btree ("prompt_id","normalized_canonical");--> statement-breakpoint
CREATE INDEX "prompts_category_idx" ON "prompts" USING btree ("category");--> statement-breakpoint
CREATE INDEX "prompts_scheduled_date_idx" ON "prompts" USING btree ("scheduled_date");