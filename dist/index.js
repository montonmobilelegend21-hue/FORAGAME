import "dotenv/config";
import "./database/migrate-on-load.js";
import { Client, Events, GatewayIntentBits, MessageFlags } from "discord.js";
import { commandByName } from "./core/commands/registry.js";
import { prisma } from "./database/client.js";
import { startRssFetcherScheduler, stopRssFetcherScheduler } from "./modules/news/rss-fetcher/scheduler.js";
import { runShutdownTasks } from "./core/lifecycle/shutdown.js";
import { musicPlayers } from "./modules/music/voice-player.js";
import { createMusicPrefixHandler } from "./modules/music/prefix-commands.js";
import { musicPanels } from "./modules/music/now-playing-panel.js";
import { canRunCommand } from "./modules/command-permissions/store.js";
const token = process.env.DISCORD_TOKEN;
if (!token) {
    throw new Error("DISCORD_TOKEN must be configured before starting the bot.");
}
const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
    rest: { timeout: 120_000 },
});
const handleMusicPrefix = createMusicPrefixHandler(musicPlayers, musicPanels);
client.once(Events.ClientReady, (readyClient) => {
    console.log(`FORAGAME is ready as ${readyClient.user.tag}.`);
    startRssFetcherScheduler(client);
});
client.on(Events.InteractionCreate, async (interaction) => {
    if (interaction.isAutocomplete()) {
        const command = commandByName.get(interaction.commandName);
        try {
            if (command?.autocomplete)
                await command.autocomplete(interaction);
            else if (!interaction.responded)
                await interaction.respond([]);
        }
        catch (error) {
            if (!isAcknowledgedInteractionError(error))
                console.error("Command autocomplete failed.", error);
            if (!interaction.responded) {
                await interaction.respond([]).catch((responseError) => {
                    if (!isAcknowledgedInteractionError(responseError))
                        console.error("Could not send empty autocomplete response.", responseError);
                });
            }
        }
        return;
    }
    if (interaction.isButton()) {
        try {
            if (await musicPanels.handleInteraction(interaction))
                return;
        }
        catch (error) {
            console.error("Music panel interaction failed.", error);
            if (interaction.deferred || interaction.replied) {
                await interaction.followUp({ content: "Kontrol panel gagal dijalankan.", flags: MessageFlags.Ephemeral }).catch(() => undefined);
            }
            else {
                await interaction.reply({ content: "Kontrol panel gagal dijalankan.", flags: MessageFlags.Ephemeral }).catch(() => undefined);
            }
            return;
        }
    }
    if (!interaction.isChatInputCommand())
        return;
    if (!interaction.inGuild()) {
        await interaction.reply({
            content: "This command can only be used in a Discord server.",
            flags: MessageFlags.Ephemeral,
        });
        return;
    }
    const command = commandByName.get(interaction.commandName);
    if (!command)
        return;
    try {
        if (!await canRunCommand(interaction, interaction.commandName)) {
            await interaction.reply({ content: "Kamu tidak memiliki permission untuk menggunakan command ini.", flags: MessageFlags.Ephemeral });
            return;
        }
        await command.execute(interaction);
    }
    catch (error) {
        console.error(`Unhandled error in /${interaction.commandName}.`, error);
        if (interaction.deferred || interaction.replied) {
            await interaction.followUp({
                content: "The command could not be completed. Please try again later.",
                flags: MessageFlags.Ephemeral,
            }).catch((responseError) => {
                if (!isAcknowledgedInteractionError(responseError))
                    console.error("Could not send command error follow-up.", responseError);
            });
        }
        else if (!interaction.replied) {
            await interaction.reply({
                content: "The command could not be completed. Please try again later.",
                flags: MessageFlags.Ephemeral,
            }).catch((responseError) => {
                if (!isAcknowledgedInteractionError(responseError))
                    console.error("Could not send command error response.", responseError);
            });
        }
    }
});
function isAcknowledgedInteractionError(error) {
    return typeof error === "object" && error !== null && "code" in error && error.code === 40060;
}
client.on(Events.MessageCreate, async (message) => {
    if (message.author.bot || !message.guild)
        return;
    if (!message.content.startsWith("?"))
        return;
    try {
        await handleMusicPrefix(message);
    }
    catch (error) {
        console.error("Music prefix command failed.", error);
        await message.reply("Perintah musik gagal dijalankan. Coba lagi.").catch(() => undefined);
    }
});
let shutdownInProgress = false;
async function shutdown(signal) {
    if (shutdownInProgress)
        return;
    shutdownInProgress = true;
    console.log(`Received ${signal}; shutting down FORAGAME.`);
    await runShutdownTasks([
        { name: "RSS scheduler", run: stopRssFetcherScheduler },
        { name: "Music players", run: () => musicPlayers.stopAll() },
        { name: "Music panels", run: () => musicPanels.stopAll() },
        { name: "Discord client", run: () => { client.destroy(); } },
        { name: "Prisma", run: () => prisma.$disconnect() },
    ], (name, error) => {
        const label = error instanceof Error ? error.name : "UnknownError";
        console.error(`[Shutdown] ${name} cleanup failed (${label}).`);
    });
}
process.once("SIGINT", () => { void shutdown("SIGINT"); });
process.once("SIGTERM", () => { void shutdown("SIGTERM"); });
await client.login(token);
