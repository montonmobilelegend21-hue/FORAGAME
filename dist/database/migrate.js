import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readdirSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export function applyDatabaseMigrations() {
    const configuredUrl = process.env.DATABASE_URL;
    const databaseUrl = configuredUrl?.startsWith("file:")
        ? configuredUrl
        : "file:./data/foragame.db";
    const databasePath = path.resolve(projectRoot, databaseUrl.slice("file:".length));
    const migrationsPath = path.join(projectRoot, "prisma", "migrations");
    mkdirSync(path.dirname(databasePath), { recursive: true });
    console.log(`[DB] SQLite database: ${databasePath}`);
    const database = new Database(databasePath);
    try {
        database.pragma("foreign_keys = ON");
        database.exec(`
      CREATE TABLE IF NOT EXISTS "_prisma_migrations" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "checksum" TEXT NOT NULL,
        "finished_at" DATETIME,
        "migration_name" TEXT NOT NULL,
        "logs" TEXT,
        "rolled_back_at" DATETIME,
        "started_at" DATETIME NOT NULL DEFAULT current_timestamp,
        "applied_steps_count" INTEGER NOT NULL DEFAULT 0
      );
    `);
        const applied = database.prepare('SELECT "checksum" FROM "_prisma_migrations" WHERE "migration_name" = ? AND "finished_at" IS NOT NULL');
        const insertStarted = database.prepare('INSERT INTO "_prisma_migrations" ("id", "checksum", "migration_name") VALUES (?, ?, ?)');
        const markFinished = database.prepare('UPDATE "_prisma_migrations" SET "finished_at" = CURRENT_TIMESTAMP, "applied_steps_count" = 1 WHERE "id" = ?');
        const migrations = readdirSync(migrationsPath, { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name)
            .sort();
        let appliedCount = 0;
        for (const migrationName of migrations) {
            const migrationFile = path.join(migrationsPath, migrationName, "migration.sql");
            const sql = readFileSync(migrationFile);
            const checksum = createHash("sha256").update(sql).digest("hex");
            const existing = applied.get(migrationName);
            if (existing) {
                if (existing.checksum !== checksum) {
                    throw new Error(`Applied migration ${migrationName} has changed; refusing to continue.`);
                }
                continue;
            }
            database.transaction(() => {
                const id = randomUUID();
                insertStarted.run(id, checksum, migrationName);
                database.exec(sql.toString("utf8"));
                markFinished.run(id);
            })();
            appliedCount += 1;
            console.log(`[DB] Applied migration ${migrationName}.`);
        }
        if (appliedCount === 0)
            console.log("[DB] Database schema is up to date.");
    }
    finally {
        database.close();
    }
}
