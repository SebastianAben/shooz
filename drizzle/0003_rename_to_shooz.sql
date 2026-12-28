ALTER TABLE "wallets" RENAME COLUMN "krill_coins" TO "shooz_coins";--> statement-breakpoint
ALTER TABLE "wallets" RENAME CONSTRAINT "wallets_krill_coins_non_negative" TO "wallets_shooz_coins_non_negative";--> statement-breakpoint
UPDATE "matches" SET "state" = replace(replace("state"::text, 'krillCoins', 'shoozCoins'), 'krill_coins', 'shooz_coins')::jsonb WHERE "state"::text ~ 'krillCoins|krill_coins';--> statement-breakpoint
UPDATE "wallets" SET "recent_requests" = replace(replace("recent_requests"::text, 'krillCoins', 'shoozCoins'), 'krill_coins', 'shooz_coins')::jsonb WHERE "recent_requests"::text ~ 'krillCoins|krill_coins';
