CREATE TABLE "ranked_players" (
	"player_id" text PRIMARY KEY NOT NULL,
	"rating" integer DEFAULT 0 NOT NULL,
	"division" text DEFAULT 'sunday_league' NOT NULL,
	"best_division" text DEFAULT 'sunday_league' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ranked_players_rating_non_negative" CHECK ("ranked_players"."rating" >= 0)
);
--> statement-breakpoint
ALTER TABLE "matches" ADD COLUMN "ranked_week" text;--> statement-breakpoint
ALTER TABLE "matches" ADD COLUMN "ranked_rating_before" integer;--> statement-breakpoint
ALTER TABLE "matches" ADD COLUMN "ranked_rating_after" integer;--> statement-breakpoint
ALTER TABLE "ranked_players" ADD CONSTRAINT "ranked_players_player_id_players_id_fk" FOREIGN KEY ("player_id") REFERENCES "public"."players"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "matches_ranked_open_player_uq" ON "matches" USING btree ("player_id") WHERE "matches"."mode" = 'ranked' AND "matches"."completed_at" IS NULL AND "matches"."ranked_week" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "matches_ranked_week_player_idx" ON "matches" USING btree ("ranked_week","player_id","base_score") WHERE "matches"."mode" = 'ranked' AND "matches"."ranked_week" IS NOT NULL;