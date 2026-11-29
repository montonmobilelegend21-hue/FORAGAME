import "dotenv/config";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, env } from "prisma/config";

const projectRoot = path.dirname(fileURLToPath(import.meta.url));
const configuredDatabaseUrl = env("DATABASE_URL");

if (!configuredDatabaseUrl.startsWith("file:")) {
  throw new Error("DATABASE_URL must be a SQLite file URL");
}

const databasePath = path.resolve(
  projectRoot,
  configuredDatabaseUrl.slice("file:".length),
);

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: { path: "prisma/migrations" },
  datasource: { url: `file:${databasePath}` },
});
