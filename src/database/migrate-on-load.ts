import "dotenv/config";
import { applyDatabaseMigrations } from "./migrate.js";

applyDatabaseMigrations();
