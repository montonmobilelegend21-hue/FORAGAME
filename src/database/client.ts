import "dotenv/config";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { PrismaClient } from "../generated/prisma/client.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl?.startsWith("file:")) {
  throw new Error("DATABASE_URL must be a SQLite file URL");
}

// Resolve DATABASE_URL from the project root, matching prisma.config.ts.
const databasePath = path.resolve(projectRoot, databaseUrl.slice("file:".length));
const adapter = new PrismaBetterSqlite3({ url: `file:${databasePath}` });

export const prisma = new PrismaClient({ adapter });
export { databasePath };
