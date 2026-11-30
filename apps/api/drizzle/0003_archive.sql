ALTER TABLE "lifecycle_states" ADD COLUMN "hidden" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- Obsolete parts are archived by default, as in new vaults.
UPDATE "lifecycle_states" SET "hidden" = true WHERE "name" = 'Obsolete';
