ALTER TABLE "NewsSource" ADD COLUMN "initialSyncCompletedAt" DATETIME;

-- Existing sources keep their established behavior. Sources created after this
-- migration retain NULL until their first complete fetch finishes.
UPDATE "NewsSource"
SET "initialSyncCompletedAt" = CURRENT_TIMESTAMP
WHERE "initialSyncCompletedAt" IS NULL;
