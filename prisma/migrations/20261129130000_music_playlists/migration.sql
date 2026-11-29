CREATE TABLE "MusicPlaylist" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "guildId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "sourceUrl" TEXT NOT NULL,
  "provider" TEXT NOT NULL DEFAULT 'youtube',
  "position" INTEGER NOT NULL,
  "tracksJson" TEXT NOT NULL DEFAULT '[]',
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "MusicPlaylist_guildId_name_key" ON "MusicPlaylist"("guildId", "name");
CREATE UNIQUE INDEX "MusicPlaylist_guildId_position_key" ON "MusicPlaylist"("guildId", "position");
CREATE INDEX "MusicPlaylist_guildId_position_idx" ON "MusicPlaylist"("guildId", "position");
