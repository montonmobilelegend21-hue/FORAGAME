import "dotenv/config";
import { applyDatabaseMigrations } from "../dist/database/migrate.js";

applyDatabaseMigrations();
