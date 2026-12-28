CREATE TABLE "ranked_closed_weeks" (
	"week_id" text PRIMARY KEY NOT NULL,
	"players" integer NOT NULL,
	"closed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ranked_week_results" (
	"week_id" text NOT NULL,
	"player_id" text NOT NULL,
	"place" integer NOT NULL,
	"weekly_score" integer NOT NULL,
	"matches_finished" integer NOT NULL,
	"division" text NOT NULL,
	"tickets" integer NOT NULL,
	"paid_at" timestamp with time zone,
	"seen_at" timestamp with time zone,
	CONSTRAINT "ranked_week_results_pk" PRIMARY KEY("player_id","week_id")
);
--> statement-breakpoint
DROP INDEX "ranked_players_board_idx";--> statement-breakpoint
ALTER TABLE "ranked_week_results" ADD CONSTRAINT "ranked_week_results_week_id_ranked_closed_weeks_week_id_fk" FOREIGN KEY ("week_id") REFERENCES "public"."ranked_closed_weeks"("week_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ranked_week_results" ADD CONSTRAINT "ranked_week_results_player_id_players_id_fk" FOREIGN KEY ("player_id") REFERENCES "public"."players"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ranked_week_results_place_uq" ON "ranked_week_results" USING btree ("week_id","place");--> statement-breakpoint
CREATE INDEX "ranked_week_results_unpaid_idx" ON "ranked_week_results" USING btree ("player_id","week_id") WHERE "ranked_week_results"."tickets" > 0 AND "ranked_week_results"."paid_at" IS NULL;--> statement-breakpoint
CREATE INDEX "ranked_players_board_idx" ON "ranked_players" USING btree ("rating" DESC NULLS LAST,"updated_at","player_id") WHERE "ranked_players"."matches_finished" >= 10;