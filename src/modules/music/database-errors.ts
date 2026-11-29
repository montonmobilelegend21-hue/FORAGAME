export function isMissingMusicPlaylistTable(error: unknown): boolean {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && error.code === "P2021";
}

export const musicMigrationHint = "Database playlist belum siap. Jalankan `npm run db:deploy`, lalu coba lagi.";
