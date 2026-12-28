CREATE TABLE "ranked_weeks" (
	"week_id" text NOT NULL,
	"player_id" text NOT NULL,
	"weekly_score" integer NOT NULL,
	"best_score" integer NOT NULL,
	"matches_finished" integer NOT NULL,
	"division" text NOT NULL,
	"reached_at" timestamp with time zone NOT NULL,
	CONSTRAINT "ranked_weeks_pk" PRIMARY KEY("player_id","week_id")
);
--> statement-breakpoint
DROP INDEX "matches_daily_date_score_idx";--> statement-breakpoint
ALTER TABLE "matches" ADD COLUMN "correct_count" integer;--> statement-breakpoint
ALTER TABLE "ranked_players" ADD COLUMN "matches_finished" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "ranked_weeks" ADD CONSTRAINT "ranked_weeks_player_id_players_id_fk" FOREIGN KEY ("player_id") REFERENCES "public"."players"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ranked_weeks_board_idx" ON "ranked_weeks" USING btree ("week_id","weekly_score" DESC NULLS LAST,"best_score" DESC NULLS LAST,"reached_at","player_id");--> statement-breakpoint
CREATE INDEX "matches_daily_board_idx" ON "matches" USING btree ("daily_date_utc","base_score" DESC NULLS LAST,"correct_count" DESC NULLS LAST,"completed_at","player_id") WHERE "matches"."mode" = 'daily' AND "matches"."correct_count" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "ranked_players_board_idx" ON "ranked_players" USING btree ("rating" DESC NULLS LAST,"updated_at","player_id");--> statement-breakpoint
UPDATE "matches" SET "correct_count" = (
	SELECT count(*) FROM jsonb_array_elements("state" -> 'results') r WHERE (r ->> 'isCorrect')::boolean
)
WHERE "completed_at" IS NOT NULL AND COALESCE(
	("state" ->> 'playerSubmittedAnswer')::boolean,
	EXISTS (SELECT 1 FROM jsonb_array_elements("state" -> 'results') r WHERE NOT (r ->> 'timedOut')::boolean)
);--> statement-breakpoint
UPDATE "ranked_players" p SET "matches_finished" = (
	SELECT count(*) FROM "matches" m
	WHERE m."player_id" = p."player_id" AND m."mode" = 'ranked' AND m."ranked_week" IS NOT NULL AND m."completed_at" IS NOT NULL
);--> statement-breakpoint
INSERT INTO "ranked_weeks" ("week_id", "player_id", "weekly_score", "best_score", "matches_finished", "division", "reached_at")
SELECT "ranked_week", "player_id",
	sum("base_score") FILTER (WHERE n <= 5), max("base_score"), count(*),
	(array_agg("state" -> 'summary' -> 'ranked' ->> 'divisionAfter' ORDER BY "completed_at" DESC))[1],
	COALESCE(max("completed_at") FILTER (WHERE n <= 5 AND "base_score" > 0), min("completed_at"))
FROM (
	SELECT *, row_number() OVER (PARTITION BY "player_id", "ranked_week" ORDER BY "base_score" DESC, "completed_at") AS n
	FROM "matches"
	WHERE "mode" = 'ranked' AND "ranked_week" IS NOT NULL AND "completed_at" IS NOT NULL
) done
GROUP BY "ranked_week", "player_id";
