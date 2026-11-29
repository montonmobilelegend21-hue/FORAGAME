import { ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, ComponentType, EmbedBuilder, InteractionContextType, MessageFlags, SlashCommandBuilder, } from "discord.js";
import { PermissionFlagsBits } from "discord.js";
import { addNewsSource, DuplicateFeedUrlError, DuplicateNewsSourceNameError, EmptySourceNameError, InvalidNewsSourceIdError, InvalidFeedUrlError, listNewsSources, NewsSourceNameTooLongError, NewsSourceNotFoundError, renameNewsSource, setNewsSourceChannel, setNewsSourceEnabled, } from "./service.js";
const pageSize = 6;
const pageButtons = {
    previous: "news-source:list:previous",
    next: "news-source:list:next",
};
function createPageEmbed(sources, page) {
    const pageCount = Math.max(1, Math.ceil(sources.length / pageSize));
    const entries = sources.slice(page * pageSize, (page + 1) * pageSize);
    return new EmbedBuilder()
        .setColor(0x5865f2)
        .setTitle("News Sources")
        .setDescription(entries
        .map((source) => {
        const safeUrl = source.feedUrl.length > 300
            ? `${source.feedUrl.slice(0, 297)}...`
            : source.feedUrl;
        const safeName = source.name.length > 100 ? `${source.name.slice(0, 97)}...` : source.name;
        const destination = source.discordChannelId ? `<#${source.discordChannelId}>` : "Belum diatur";
        return `**${safeName}** (ID: ${source.id})\n${safeUrl}\nStatus: ${source.enabled ? "Enabled" : "Disabled"}\nChannel: ${destination}`;
    })
        .join("\n\n"))
        .setFooter({ text: `Page ${page + 1} of ${pageCount} • ${sources.length} source(s)` });
}
function createPageButtons(page, pageCount) {
    return new ActionRowBuilder().addComponents(new ButtonBuilder()
        .setCustomId(pageButtons.previous)
        .setLabel("Previous")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(page === 0), new ButtonBuilder()
        .setCustomId(pageButtons.next)
        .setLabel("Next")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(page >= pageCount - 1));
}
async function handleList(interaction) {
    const sources = await listNewsSources();
    if (sources.length === 0) {
        await interaction.reply({
            embeds: [new EmbedBuilder().setColor(0x5865f2).setTitle("News Sources").setDescription("No RSS sources have been added yet.")],
            flags: MessageFlags.Ephemeral,
        });
        return;
    }
    const pageCount = Math.ceil(sources.length / pageSize);
    let page = 0;
    await interaction.reply({
        embeds: [createPageEmbed(sources, page)],
        components: pageCount > 1 ? [createPageButtons(page, pageCount)] : [],
        flags: MessageFlags.Ephemeral,
    });
    if (pageCount < 2)
        return;
    const reply = await interaction.fetchReply();
    const collector = reply.createMessageComponentCollector({
        componentType: ComponentType.Button,
        time: 3 * 60 * 1000,
    });
    collector.on("collect", async (buttonInteraction) => {
        if (buttonInteraction.user.id !== interaction.user.id) {
            await buttonInteraction.reply({
                content: "Only the user who ran this command can change pages.",
                flags: MessageFlags.Ephemeral,
            });
            return;
        }
        page = buttonInteraction.customId === pageButtons.next
            ? Math.min(page + 1, pageCount - 1)
            : Math.max(page - 1, 0);
        await buttonInteraction.update({
            embeds: [createPageEmbed(sources, page)],
            components: [createPageButtons(page, pageCount)],
        });
    });
    collector.on("end", () => {
        void interaction.editReply({ components: [] }).catch((error) => {
            console.error("Failed to remove expired news source pagination controls.", error);
        });
    });
}
async function execute(interaction) {
    try {
        switch (interaction.options.getSubcommand()) {
            case "add": {
                const name = interaction.options.getString("name", true);
                const feedUrl = interaction.options.getString("feed-url", true);
                const source = await addNewsSource(name, feedUrl);
                await interaction.reply({
                    content: `RSS source **${source.name}** was added with ID ${source.id} and is enabled.`,
                    flags: MessageFlags.Ephemeral,
                });
                return;
            }
            case "list":
                await handleList(interaction);
                return;
            case "enable":
            case "disable": {
                const id = interaction.options.getInteger("id", true);
                const enabled = interaction.options.getSubcommand() === "enable";
                const updated = await setNewsSourceEnabled(id, enabled);
                if (!updated) {
                    await interaction.reply({
                        content: `No RSS source was found with ID ${id}.`,
                        flags: MessageFlags.Ephemeral,
                    });
                    return;
                }
                await interaction.reply({
                    content: `RSS source ${id} is now ${enabled ? "enabled" : "disabled"}. Existing articles were preserved.`,
                    flags: MessageFlags.Ephemeral,
                });
                return;
            }
            case "rename": {
                const id = interaction.options.getInteger("source-id", true);
                const newName = interaction.options.getString("new-name", true);
                const source = await renameNewsSource(id, newName);
                await interaction.reply({
                    content: `RSS source ${id} was renamed to **${source.name}**. Its feed URL, channel, articles, and delivery history were unchanged.`,
                    flags: MessageFlags.Ephemeral,
                });
                return;
            }
            case "set-channel": {
                const id = interaction.options.getInteger("id", true);
                const selectedChannel = interaction.options.getChannel("channel", true);
                const guild = interaction.guild;
                if (!guild) {
                    await interaction.reply({ content: "This command can only be used in a Discord server.", flags: MessageFlags.Ephemeral });
                    return;
                }
                const channel = await guild.channels.fetch(selectedChannel.id);
                if (!channel || (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement)) {
                    await interaction.reply({ content: "Choose a server text or announcement channel.", flags: MessageFlags.Ephemeral });
                    return;
                }
                const botMember = interaction.guild.members.me ?? await interaction.guild.members.fetchMe();
                const permissions = channel.permissionsFor(botMember);
                if (!permissions?.has([
                    PermissionFlagsBits.ViewChannel,
                    PermissionFlagsBits.SendMessages,
                    PermissionFlagsBits.EmbedLinks,
                ])) {
                    await interaction.reply({
                        content: "I need View Channel, Send Messages, and Embed Links permissions in that channel.",
                        flags: MessageFlags.Ephemeral,
                    });
                    return;
                }
                const updated = await setNewsSourceChannel(id, channel.id);
                if (!updated) {
                    await interaction.reply({ content: `No RSS source was found with ID ${id}.`, flags: MessageFlags.Ephemeral });
                    return;
                }
                await interaction.reply({
                    content: `RSS source ${id} will route news to <#${channel.id}>.`,
                    flags: MessageFlags.Ephemeral,
                });
                return;
            }
            case "remove-channel": {
                const id = interaction.options.getInteger("id", true);
                const updated = await setNewsSourceChannel(id, null);
                await interaction.reply({
                    content: updated
                        ? `The destination channel was removed from RSS source ${id}. The source and its articles were kept.`
                        : `No RSS source was found with ID ${id}.`,
                    flags: MessageFlags.Ephemeral,
                });
                return;
            }
            default:
                await interaction.reply({
                    content: "Unknown news source action.",
                    flags: MessageFlags.Ephemeral,
                });
        }
    }
    catch (error) {
        if (error instanceof EmptySourceNameError) {
            await interaction.reply({ content: "Source name cannot be empty.", flags: MessageFlags.Ephemeral });
            return;
        }
        if (error instanceof InvalidNewsSourceIdError) {
            await interaction.reply({ content: "Enter a valid positive source ID.", flags: MessageFlags.Ephemeral });
            return;
        }
        if (error instanceof NewsSourceNotFoundError) {
            await interaction.reply({ content: "No RSS source was found with that ID.", flags: MessageFlags.Ephemeral });
            return;
        }
        if (error instanceof DuplicateNewsSourceNameError) {
            await interaction.reply({ content: "Another RSS source already uses that name.", flags: MessageFlags.Ephemeral });
            return;
        }
        if (error instanceof NewsSourceNameTooLongError) {
            await interaction.reply({ content: "Source name must be 100 characters or fewer.", flags: MessageFlags.Ephemeral });
            return;
        }
        if (error instanceof InvalidFeedUrlError) {
            await interaction.reply({ content: "Enter a valid feed URL using HTTP or HTTPS.", flags: MessageFlags.Ephemeral });
            return;
        }
        if (error instanceof DuplicateFeedUrlError) {
            await interaction.reply({ content: "A source with this feed URL already exists.", flags: MessageFlags.Ephemeral });
            return;
        }
        console.error("News source command failed.", error);
        if (interaction.deferred || interaction.replied) {
            await interaction.followUp({
                content: "The news source operation failed. Please try again later.",
                flags: MessageFlags.Ephemeral,
            });
        }
        else {
            await interaction.reply({
                content: "The news source operation failed. Please try again later.",
                flags: MessageFlags.Ephemeral,
            });
        }
    }
}
export const newsSourceCommand = {
    data: new SlashCommandBuilder()
        .setName("news-source")
        .setDescription("Manage RSS news sources")
        .setContexts(InteractionContextType.Guild)
        .addSubcommand((subcommand) => subcommand
        .setName("add")
        .setDescription("Add an RSS source")
        .addStringOption((option) => option.setName("name").setDescription("Display name").setMaxLength(100).setRequired(true))
        .addStringOption((option) => option.setName("feed-url").setDescription("HTTP or HTTPS RSS feed URL").setMaxLength(2048).setRequired(true)))
        .addSubcommand((subcommand) => subcommand.setName("list").setDescription("List RSS sources"))
        .addSubcommand((subcommand) => subcommand
        .setName("enable")
        .setDescription("Enable an RSS source")
        .addIntegerOption((option) => option.setName("id").setDescription("News source ID").setMinValue(1).setRequired(true)))
        .addSubcommand((subcommand) => subcommand
        .setName("disable")
        .setDescription("Disable an RSS source")
        .addIntegerOption((option) => option.setName("id").setDescription("News source ID").setMinValue(1).setRequired(true)))
        .addSubcommand((subcommand) => subcommand
        .setName("rename")
        .setDescription("Rename an RSS source")
        .addIntegerOption((option) => option.setName("source-id").setDescription("News source ID").setMinValue(1).setRequired(true))
        .addStringOption((option) => option.setName("new-name").setDescription("New display name").setMaxLength(100).setRequired(true)))
        .addSubcommand((subcommand) => subcommand
        .setName("set-channel")
        .setDescription("Set the Discord destination for a source")
        .addIntegerOption((option) => option.setName("id").setDescription("News source ID").setMinValue(1).setRequired(true))
        .addChannelOption((option) => option
        .setName("channel")
        .setDescription("Destination text or announcement channel")
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
        .setRequired(true)))
        .addSubcommand((subcommand) => subcommand
        .setName("remove-channel")
        .setDescription("Remove a source's Discord destination")
        .addIntegerOption((option) => option.setName("id").setDescription("News source ID").setMinValue(1).setRequired(true))),
    execute,
};
