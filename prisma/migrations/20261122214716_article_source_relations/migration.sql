-- CreateTable
CREATE TABLE "ArticleSource" (
    "articleId" INTEGER NOT NULL,
    "sourceId" INTEGER NOT NULL,
    "guid" TEXT,

    PRIMARY KEY ("articleId", "sourceId"),
    CONSTRAINT "ArticleSource_articleId_fkey" FOREIGN KEY ("articleId") REFERENCES "Article" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ArticleSource_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "NewsSource" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- Preserve the original source association for every article during migration.
INSERT INTO "ArticleSource" ("articleId", "sourceId", "guid")
SELECT "id", "sourceId", "guid" FROM "Article";

-- CreateIndex
CREATE INDEX "ArticleSource_sourceId_articleId_idx" ON "ArticleSource"("sourceId", "articleId");

-- CreateIndex
CREATE UNIQUE INDEX "ArticleSource_sourceId_guid_key" ON "ArticleSource"("sourceId", "guid");
