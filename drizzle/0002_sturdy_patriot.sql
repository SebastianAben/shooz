ALTER TABLE "players" ADD COLUMN "display_name" text;--> statement-breakpoint
ALTER TABLE "players" ADD COLUMN "display_name_changed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "players" ADD COLUMN "moved_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "players_display_name_lower_uq" ON "players" USING btree (lower("display_name")) WHERE "players"."display_name" IS NOT NULL;