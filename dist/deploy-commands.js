import "dotenv/config";
import { REST, Routes } from "discord.js";
import { commands } from "./core/commands/registry.js";
const token = process.env.DISCORD_TOKEN;
const clientId = process.env.DISCORD_CLIENT_ID;
const guildId = process.env.DISCORD_GUILD_ID;
if (!token || !clientId || !guildId) {
    throw new Error("DISCORD_TOKEN, DISCORD_CLIENT_ID, and DISCORD_GUILD_ID must be configured to deploy commands.");
}
const rest = new REST({ version: "10" }).setToken(token);
try {
    await rest.put(Routes.applicationGuildCommands(clientId, guildId), {
        body: commands.map((command) => command.data.toJSON()),
    });
    console.log(`Registered ${commands.length} guild command(s) for guild ${guildId}.`);
}
catch (error) {
    console.error("Failed to register Discord application commands.", error);
    process.exitCode = 1;
}
