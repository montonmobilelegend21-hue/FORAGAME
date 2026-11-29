import { ChannelType, InteractionContextType, MessageFlags, PermissionFlagsBits, SlashCommandBuilder, } from "discord.js";
import { prisma } from "../../../database/client.js";
import { createArticleEmbed } from "../discord-delivery/service.js";
import { fetchArticleMetadata } from "../rss-fetcher/article-metadata.js";
import { fetchLatestEsportsIdArticle, isSupportedEsportsIdSitemap } from "./sitemap-preview.js";
function response(interaction, content) {
    return interaction.deferred || interaction.replied
        ? interaction.editReply({ content })
        : interaction.reply({ content, flags: MessageFlags.Ephemeral });
}
function metadataTitle(value, fallback) {
    const cleaned = value?.replace(/\s*\|\s*Esports ID\s*$/i, "").trim();
    return cleaned || fallback;
}
export function createNewsTestCommand(dependencies = {}) {
    const fetchLatestArticle = dependencies.fetchLatestArticle ?? fetchLatestEsportsIdArticle;
    const fetchMetadata = dependencies.fetchMetadata ?? fetchArticleMetadata;
    return {
        data: new SlashCommandBuilder()
            .setName("news-test")
            .setDescription("Send a one-time preview of the latest Esports ID MLBB article")
            .setContexts(InteractionContextType.Guild)
            .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
            .addIntegerOption((option) => option
            .setName("source-id")
            .setDescription("Active Esports ID sitemap source ID")
            .setMinValue(1)
            .setRequired(true)),
        execute: async (interaction) => {
            if (!interaction.inGuild() || !interaction.guild) {
                await response(interaction, "This command can only be used in a Discord server.");
                return;
            }
            if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
                await response(interaction, "Only server administrators can use this command.");
                return;
            }
            const sourceId = interaction.options.getInteger("source-id", true);
            if (!Number.isSafeInteger(sourceId) || sourceId < 1) {
                await response(interaction, "Enter a valid positive source ID.");
                return;
            }
            try {
                const source = await prisma.newsSource.findUnique({
                    where: { id: sourceId },
                    select: { id: true, name: true, feedUrl: true, enabled: true, discordChannelId: true },
                });
                if (!source) {
                    await response(interaction, `No news source was found with ID ${sourceId}.`);
                    return;
                }
                if (!source.enabled) {
                    await response(interaction, "That news source is disabled. Enable it before testing.");
                    return;
                }
                if (!source.discordChannelId) {
                    await response(interaction, "That source has no destination channel configured.");
                    return;
                }
                if (!isSupportedEsportsIdSitemap(source.feedUrl)) {
                    await response(interaction, "This test supports only the configured Esports ID Mobile Legends sitemap.");
                    return;
                }
                const guild = interaction.guild;
                let channel;
                try {
                    const fetchedChannel = await guild.channels.fetch(source.discordChannelId);
                    channel = fetchedChannel
                        && (fetchedChannel.type === ChannelType.GuildText || fetchedChannel.type === ChannelType.GuildAnnouncement)
                        ? fetchedChannel
                        : null;
                }
                catch {
                    channel = null;
                }
                if (!channel || channel.guildId !== guild.id) {
                    await response(interaction, "The configured destination is not a text channel in this server.");
                    return;
                }
                let botMember;
                try {
                    botMember = guild.members.me ?? await guild.members.fetchMe();
                }
                catch {
                    await response(interaction, "I could not verify my permissions in the destination channel.");
                    return;
                }
                const permissions = channel.permissionsFor(botMember);
                if (!permissions?.has([
                    PermissionFlagsBits.ViewChannel,
                    PermissionFlagsBits.SendMessages,
                    PermissionFlagsBits.EmbedLinks,
                ])) {
                    await response(interaction, "I need View Channel, Send Messages, and Embed Links permissions in the configured channel.");
                    return;
                }
                await interaction.deferReply({ flags: MessageFlags.Ephemeral });
                let article;
                try {
                    article = await fetchLatestArticle(source.feedUrl);
                }
                catch (error) {
                    const errorName = error instanceof Error ? error.name : "UnknownError";
                    console.warn(`[NEWS-TEST] Sitemap request failed (${errorName}).`);
                    await interaction.editReply({ content: "The Esports ID sitemap could not be read. No preview was sent." });
                    return;
                }
                if (!article) {
                    await interaction.editReply({ content: "The sitemap contains no eligible Mobile Legends articles. No preview was sent." });
                    return;
                }
                let metadata = null;
                try {
                    metadata = await fetchMetadata(article.url, "www.esports.id");
                }
                catch (error) {
                    const errorName = error instanceof Error ? error.name : "UnknownError";
                    console.warn(`[NEWS-TEST] Article metadata was unavailable (${errorName}); sending without optional metadata.`);
                }
                const embed = createArticleEmbed({
                    title: metadataTitle(metadata?.ogTitle, article.title),
                    url: article.url,
                    summary: metadata?.ogDescription ?? null,
                    publishedAt: article.publishedAt,
                    publisherUrl: metadata?.canonicalUrl ?? article.url,
                    publisherName: metadata?.siteName ?? source.name,
                    imageUrl: metadata?.ogImage ?? null,
                    authorName: metadata?.authorName ?? null,
                }, source.name);
                try {
                    await channel.send({ embeds: [embed] });
                }
                catch (error) {
                    const errorName = error instanceof Error ? error.name : "UnknownError";
                    console.error(`[NEWS-TEST] Discord preview send failed (${errorName}).`);
                    await interaction.editReply({ content: "Discord could not send the preview. Check the bot's channel permissions and try again." });
                    return;
                }
                const safeTitle = article.title.slice(0, 180);
                await interaction.editReply({ content: `Preview sent to <#${channel.id}> for “${safeTitle}”.` });
            }
            catch (error) {
                const errorName = error instanceof Error ? error.name : "UnknownError";
                console.error(`[NEWS-TEST] Command failed (${errorName}).`);
                await response(interaction, "The news preview test failed. Please try again later.");
            }
        },
    };
}
export const newsTestCommand = createNewsTestCommand();
