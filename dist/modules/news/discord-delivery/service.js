import { ChannelType, EmbedBuilder, PermissionFlagsBits, } from "discord.js";
import { NewsDeliveryStatus, Prisma } from "../../../generated/prisma/client.js";
import { prisma } from "../../../database/client.js";
const pendingLeaseMs = 30 * 60 * 1000;
const maxArticlesPerSource = 20;
const embedColor = 0x5865f2;
function errorMessage(error) {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : "Unknown error";
    return message.slice(0, 1000);
}
function channelErrorName(error) {
    return error instanceof Error ? error.name : "UnknownError";
}
function isUniqueConstraintError(error) {
    return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}
async function claimDelivery(articleId, channelId) {
    let delivery = await prisma.newsDelivery.findUnique({
        where: { articleId_channelId: { articleId, channelId } },
    });
    if (!delivery) {
        try {
            delivery = await prisma.newsDelivery.create({
                data: { articleId, channelId, status: NewsDeliveryStatus.PENDING },
            });
        }
        catch (error) {
            if (!isUniqueConstraintError(error))
                throw error;
            delivery = await prisma.newsDelivery.findUnique({
                where: { articleId_channelId: { articleId, channelId } },
            });
            if (!delivery)
                return "busy";
        }
    }
    if (delivery.status === NewsDeliveryStatus.SENT)
        return "sent";
    if (delivery.status === NewsDeliveryStatus.FAILED) {
        const claim = await prisma.newsDelivery.updateMany({
            where: { id: delivery.id, status: NewsDeliveryStatus.FAILED },
            data: {
                status: NewsDeliveryStatus.PENDING,
                attemptedAt: new Date(),
                errorMessage: null,
            },
        });
        return claim.count === 1 ? "claimed" : "busy";
    }
    if (delivery.attemptedAt === null) {
        const claim = await prisma.newsDelivery.updateMany({
            where: { id: delivery.id, status: NewsDeliveryStatus.PENDING, attemptedAt: null },
            data: { attemptedAt: new Date() },
        });
        return claim.count === 1 ? "claimed" : "busy";
    }
    if (Date.now() - delivery.attemptedAt.getTime() < pendingLeaseMs)
        return "busy";
    const uncertainty = "Previous send outcome is unknown after a stale PENDING record. Retrying later can create a duplicate if Discord accepted the prior message.";
    const recovery = await prisma.newsDelivery.updateMany({
        where: {
            id: delivery.id,
            status: NewsDeliveryStatus.PENDING,
            attemptedAt: delivery.attemptedAt,
        },
        data: { status: NewsDeliveryStatus.FAILED, errorMessage: uncertainty },
    });
    return recovery.count === 1 ? "uncertain" : "busy";
}
async function resolveDestination(channelId, client) {
    const channel = await client.channels.fetch(channelId);
    if (!channel)
        throw new Error("Destination channel was not found.");
    if (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement) {
        throw new Error("Destination is not a guild text or announcement channel.");
    }
    const botMember = channel.guild.members.me ?? await channel.guild.members.fetchMe();
    const permissions = channel.permissionsFor(botMember);
    if (!permissions?.has([
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.EmbedLinks,
    ])) {
        throw new Error("Bot is missing View Channel, Send Messages, or Embed Links permission.");
    }
    return channel;
}
async function isCurrentSourceRoute(source) {
    const current = await prisma.newsSource.findUnique({
        where: { id: source.id },
        select: { enabled: true, discordChannelId: true, channelActivatedAt: true, initialSyncCompletedAt: true },
    });
    return Boolean(current?.enabled
        && current.discordChannelId === source.discordChannelId
        && current.channelActivatedAt?.getTime() === source.channelActivatedAt.getTime()
        && current.initialSyncCompletedAt?.getTime() === source.initialSyncCompletedAt.getTime());
}
export function createArticleEmbed(article, sourceName) {
    let articleUrl = article.url;
    try {
        const publisherUrl = article.publisherUrl ? new URL(article.publisherUrl) : null;
        if (publisherUrl && (publisherUrl.protocol === "http:" || publisherUrl.protocol === "https:")) {
            articleUrl = publisherUrl.toString();
        }
    }
    catch {
        // Keep the deduplication URL as the safe link fallback.
    }
    const embed = new EmbedBuilder()
        .setColor(embedColor)
        .setTitle(article.title.slice(0, 256))
        .setURL(articleUrl)
        .setAuthor({ name: (article.publisherName?.trim() || sourceName).slice(0, 256) });
    const summary = article.summary?.trim();
    if (summary) {
        const description = summary.length > 4096 ? `${summary.slice(0, 4093)}...` : summary;
        embed.setDescription(description);
    }
    if (article.publishedAt && !Number.isNaN(article.publishedAt.getTime())) {
        embed.setTimestamp(article.publishedAt);
    }
    if (article.authorName?.trim()) {
        embed.setFooter({ text: `Penulis: ${article.authorName.trim().slice(0, 2000)}` });
    }
    if (article.imageUrl) {
        try {
            const imageUrl = new URL(article.imageUrl);
            if (imageUrl.protocol === "http:" || imageUrl.protocol === "https:") {
                embed.setImage(imageUrl.toString());
            }
        }
        catch {
            // An invalid optional image must not prevent delivery.
        }
    }
    return embed;
}
async function markFailed(deliveryId, error) {
    await prisma.newsDelivery.update({
        where: { id: deliveryId },
        data: {
            status: NewsDeliveryStatus.FAILED,
            errorMessage: errorMessage(error),
        },
    });
}
function isValidArticle(article) {
    if (!article.title.trim())
        return false;
    try {
        const url = new URL(article.url);
        return (url.protocol === "http:" || url.protocol === "https:") && url.toString().length <= 2048;
    }
    catch {
        return false;
    }
}
async function deliverSource(client, source, processedArticleChannels) {
    const eligibilityBaseline = new Date(Math.max(source.channelActivatedAt.getTime(), source.initialSyncCompletedAt.getTime()));
    const articles = await prisma.article.findMany({
        where: {
            articleSources: { some: { sourceId: source.id, createdAt: { gte: eligibilityBaseline } } },
            deliveries: {
                none: {
                    channelId: source.discordChannelId,
                    status: NewsDeliveryStatus.SENT,
                },
            },
        },
        orderBy: [{ publishedAt: "desc" }, { discoveredAt: "desc" }, { id: "desc" }],
        take: maxArticlesPerSource,
    });
    if (articles.length === 0)
        return { sent: 0, failed: 0, skipped: 0 };
    let destination;
    let destinationFailure;
    try {
        destination = await resolveDestination(source.discordChannelId, client);
        console.log(`[DELIVERY] Channel: #${destination.name}`);
    }
    catch (error) {
        destinationFailure = error;
        console.error(`[DELIVERY] Channel unavailable for ${source.name} (${channelErrorName(error)}).`);
    }
    if (!(await isCurrentSourceRoute(source))) {
        console.log(`[DELIVERY] Source skipped: ${source.name} (routing changed during delivery setup).`);
        return { sent: 0, failed: 0, skipped: articles.length };
    }
    let sent = 0;
    let failed = 0;
    let skipped = 0;
    for (const article of articles) {
        if (!(await isCurrentSourceRoute(source))) {
            console.log(`[DELIVERY] Remaining articles skipped: ${source.name} (routing changed during delivery).`);
            break;
        }
        const deliveryKey = `${article.id}:${source.discordChannelId}`;
        if (processedArticleChannels.has(deliveryKey)) {
            skipped += 1;
            continue;
        }
        // Mark before claiming/sending so a failed attempt is not repeated through
        // another source configured with the same channel in this same cycle.
        processedArticleChannels.add(deliveryKey);
        try {
            const claim = await claimDelivery(article.id, source.discordChannelId);
            if (claim !== "claimed") {
                skipped += 1;
                if (claim === "uncertain") {
                    console.warn(`[DELIVERY] Article ${article.id} has a stale PENDING record; marked FAILED for retry next cycle.`);
                }
                continue;
            }
            const delivery = await prisma.newsDelivery.findUniqueOrThrow({
                where: { articleId_channelId: { articleId: article.id, channelId: source.discordChannelId } },
            });
            if (!isValidArticle(article)) {
                await markFailed(delivery.id, new Error("Article has an invalid title or HTTP/HTTPS URL."));
                failed += 1;
                console.warn(`[DELIVERY] Article ${article.id} skipped because its title or URL is invalid.`);
                continue;
            }
            if (destinationFailure || !destination) {
                await markFailed(delivery.id, destinationFailure ?? new Error("Destination channel is unavailable."));
                failed += 1;
                continue;
            }
            if (!(await isCurrentSourceRoute(source))) {
                await markFailed(delivery.id, new Error("Source routing changed before the Discord send."));
                processedArticleChannels.delete(deliveryKey);
                failed += 1;
                break;
            }
            let message;
            try {
                message = await destination.send({ embeds: [createArticleEmbed(article, source.name)] });
            }
            catch (error) {
                try {
                    await markFailed(delivery.id, error);
                }
                catch (databaseError) {
                    console.error(`[DELIVERY] Could not save failure state for article ${article.id} (${channelErrorName(databaseError)}).`);
                }
                failed += 1;
                console.error(`[DELIVERY] Article ${article.id} failed (${channelErrorName(error)}).`);
                continue;
            }
            try {
                await prisma.newsDelivery.update({
                    where: { id: delivery.id },
                    data: {
                        status: NewsDeliveryStatus.SENT,
                        discordMessageId: message.id,
                        attemptedAt: delivery.attemptedAt ?? new Date(),
                        deliveredAt: new Date(),
                        errorMessage: null,
                    },
                });
                sent += 1;
            }
            catch (error) {
                failed += 1;
                console.error(`[DELIVERY] Discord accepted article ${article.id}, but SENT state could not be saved (${channelErrorName(error)}). Leaving PENDING for stale-record recovery.`);
            }
        }
        catch (error) {
            failed += 1;
            console.error(`[DELIVERY] Article ${article.id} failed (${channelErrorName(error)}).`);
        }
    }
    return { sent, failed, skipped };
}
export async function deliverPendingNews(client) {
    console.log("[DELIVERY] Starting delivery cycle...");
    let sources;
    try {
        sources = await prisma.newsSource.findMany({
            where: { enabled: true },
            select: {
                id: true,
                name: true,
                enabled: true,
                discordChannelId: true,
                channelActivatedAt: true,
                initialSyncCompletedAt: true,
            },
            orderBy: { id: "asc" },
        });
    }
    catch (error) {
        console.error(`[DELIVERY] Could not load sources (${channelErrorName(error)}).`);
        console.log("[DELIVERY] Delivery cycle completed. Sent articles: 0");
        return;
    }
    let totalSent = 0;
    const processedArticleChannels = new Set();
    for (const listedSource of sources) {
        console.log(`[DELIVERY] Source: ${listedSource.name}`);
        try {
            const source = await prisma.newsSource.findUnique({
                where: { id: listedSource.id },
                select: {
                    id: true,
                    name: true,
                    enabled: true,
                    discordChannelId: true,
                    channelActivatedAt: true,
                    initialSyncCompletedAt: true,
                },
            });
            if (!source?.enabled) {
                console.log(`[DELIVERY] Source skipped: ${listedSource.name} (disabled).`);
                continue;
            }
            const destinationChannelId = source.discordChannelId;
            if (!destinationChannelId) {
                console.log(`[DELIVERY] Source skipped: ${source.name} (no destination channel).`);
                continue;
            }
            if (!source.channelActivatedAt) {
                console.warn(`[DELIVERY] Source skipped: ${source.name} (channel baseline is missing).`);
                continue;
            }
            if (!source.initialSyncCompletedAt) {
                console.log(`[DELIVERY] Source skipped: ${source.name} (initial sync is incomplete).`);
                continue;
            }
            const result = await deliverSource(client, {
                ...source,
                discordChannelId: destinationChannelId,
                channelActivatedAt: source.channelActivatedAt,
                initialSyncCompletedAt: source.initialSyncCompletedAt,
            }, processedArticleChannels);
            totalSent += result.sent;
            console.log(`[DELIVERY] Sent articles: ${result.sent}`);
            console.log(`[DELIVERY] Failed articles: ${result.failed}`);
            console.log(`[DELIVERY] Skipped articles: ${result.skipped}`);
        }
        catch (error) {
            console.error(`[DELIVERY] Source failed: ${listedSource.name} (${channelErrorName(error)}).`);
        }
    }
    console.log(`[DELIVERY] Delivery cycle completed. Sent articles: ${totalSent}`);
}
