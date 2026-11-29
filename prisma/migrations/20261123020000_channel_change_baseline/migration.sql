ALTER TABLE "ArticleSource" ADD COLUMN "createdAt" DATETIME;

-- Existing links predate channel activation tracking and must remain baseline history.
UPDATE "ArticleSource"
SET "createdAt" = '1970-01-01T00:00:00.000Z'
WHERE "createdAt" IS NULL;

ALTER TABLE "NewsSource" ADD COLUMN "channelActivatedAt" DATETIME;

-- Existing configured channels start with an empty delivery baseline after migration.
UPDATE "NewsSource"
SET "channelActivatedAt" = CURRENT_TIMESTAMP
WHERE "discordChannelId" IS NOT NULL;

CREATE INDEX "ArticleSource_sourceId_createdAt_idx" ON "ArticleSource"("sourceId", "createdAt");
