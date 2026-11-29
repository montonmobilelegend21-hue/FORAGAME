// Bot-Hosting.net starts the root-level `index.js` by default.
// Load persisted configuration, apply schema migrations, then start the bot.
await import("dotenv/config");
const { applyDatabaseMigrations } = await import("./dist/database/migrate.js");
applyDatabaseMigrations();
await import("./dist/index.js");
