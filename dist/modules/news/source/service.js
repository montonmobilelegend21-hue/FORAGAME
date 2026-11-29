import { Prisma } from "../../../generated/prisma/client.js";
import { prisma } from "../../../database/client.js";
export class InvalidFeedUrlError extends Error {
    constructor() {
        super("Feed URL must be a valid HTTP or HTTPS URL.");
        this.name = "InvalidFeedUrlError";
    }
}
export class DuplicateFeedUrlError extends Error {
    constructor() {
        super("A news source with this feed URL already exists.");
        this.name = "DuplicateFeedUrlError";
    }
}
export class EmptySourceNameError extends Error {
    constructor() {
        super("Source name cannot be empty.");
        this.name = "EmptySourceNameError";
    }
}
export class InvalidNewsSourceIdError extends Error {
    constructor() {
        super("News source ID must be a positive integer.");
        this.name = "InvalidNewsSourceIdError";
    }
}
export class NewsSourceNotFoundError extends Error {
    constructor(id) {
        super(`News source ${id} was not found.`);
        this.name = "NewsSourceNotFoundError";
    }
}
export class DuplicateNewsSourceNameError extends Error {
    constructor() {
        super("A news source with this name already exists.");
        this.name = "DuplicateNewsSourceNameError";
    }
}
export class NewsSourceNameTooLongError extends Error {
    constructor() {
        super("Source name cannot exceed 100 characters.");
        this.name = "NewsSourceNameTooLongError";
    }
}
function nextChannelActivation(previous) {
    // SQLite DateTime comparisons have millisecond precision. Advance at least
    // one millisecond so an in-flight fetch begun before the change sorts before
    // the new baseline, including rapid successive route changes.
    return new Date(Math.max(Date.now() + 1, (previous?.getTime() ?? 0) + 1));
}
export async function addNewsSource(nameInput, feedUrlInput) {
    const name = nameInput.trim();
    if (!name)
        throw new EmptySourceNameError();
    let feedUrl;
    try {
        const parsedUrl = new URL(feedUrlInput.trim());
        if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
            throw new InvalidFeedUrlError();
        }
        feedUrl = parsedUrl.toString();
    }
    catch (error) {
        if (error instanceof InvalidFeedUrlError)
            throw error;
        throw new InvalidFeedUrlError();
    }
    const existingSource = await prisma.newsSource.findUnique({ where: { feedUrl } });
    if (existingSource)
        throw new DuplicateFeedUrlError();
    try {
        return await prisma.newsSource.create({ data: { name, feedUrl } });
    }
    catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
            throw new DuplicateFeedUrlError();
        }
        throw error;
    }
}
export function listNewsSources() {
    return prisma.newsSource.findMany({ orderBy: [{ name: "asc" }, { id: "asc" }] });
}
export async function renameNewsSource(id, nameInput) {
    if (!Number.isSafeInteger(id) || id < 1)
        throw new InvalidNewsSourceIdError();
    const name = nameInput.trim();
    if (!name)
        throw new EmptySourceNameError();
    if (name.length > 100)
        throw new NewsSourceNameTooLongError();
    const source = await prisma.newsSource.findUnique({ where: { id }, select: { id: true } });
    if (!source)
        throw new NewsSourceNotFoundError(id);
    const duplicate = await prisma.newsSource.findFirst({
        where: { name, id: { not: id } },
        select: { id: true },
    });
    if (duplicate)
        throw new DuplicateNewsSourceNameError();
    try {
        return await prisma.newsSource.update({ where: { id }, data: { name } });
    }
    catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") {
            throw new NewsSourceNotFoundError(id);
        }
        throw error;
    }
}
export async function setNewsSourceChannel(id, channelId) {
    return prisma.$transaction(async (transaction) => {
        const source = await transaction.newsSource.findUnique({
            where: { id },
            select: { discordChannelId: true, channelActivatedAt: true },
        });
        if (!source)
            return false;
        if (source.discordChannelId === channelId)
            return true;
        await transaction.newsSource.update({
            where: { id },
            data: {
                discordChannelId: channelId,
                ...(channelId === null ? {} : { channelActivatedAt: nextChannelActivation(source.channelActivatedAt) }),
            },
        });
        return true;
    });
}
export async function setNewsSourceEnabled(id, enabled) {
    return prisma.$transaction(async (transaction) => {
        const source = await transaction.newsSource.findUnique({
            where: { id },
            select: { enabled: true, discordChannelId: true, channelActivatedAt: true },
        });
        if (!source)
            return false;
        if (source.enabled === enabled)
            return true;
        await transaction.newsSource.update({
            where: { id },
            data: {
                enabled,
                ...(enabled && source.discordChannelId ? { channelActivatedAt: nextChannelActivation(source.channelActivatedAt) } : {}),
            },
        });
        return true;
    });
}
