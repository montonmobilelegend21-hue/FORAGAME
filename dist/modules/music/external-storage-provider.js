import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
const supportedExtensions = new Set([".mp3", ".m4a", ".aac", ".ogg", ".opus", ".wav", ".flac", ".webm"]);
const indexCacheMs = 30_000;
const manifestMaxBytes = 2 * 1024 * 1024;
const maxManifestTracks = 10_000;
const externalRequestTimeoutMs = 15_000;
function normalize(value) {
    return value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}
function displayTitle(filePath) {
    return path.basename(filePath, path.extname(filePath))
        .replace(/\s+\[[A-Za-z0-9_-]{6,20}\]\s+[a-f0-9]{8}$/i, "")
        .replace(/\s*[-\u2013\u2014|]\s*(?:official\s+)?(?:lyrics?(?:\s+video)?|lyric\s+video|lirik(?:\s+video)?)\s*$/i, "")
        .replace(/\s+/g, " ")
        .trim();
}
function normalizeTrackIdentity(value) {
    return normalize(value
        .replace(/\[[A-Za-z0-9_-]{6,20}\]\s+[a-f0-9]{8}$/i, " ")
        .replace(/\[(?:official\s+)?(?:lyrics?(?:\s+video)?|lyric\s+video|lirik(?:\s+video)?)\]/gi, " ")
        .replace(/\b(?:official|audio|music\s+video|video|lyrics?|lyric|lirik|mv|hd|4k)\b/gi, " "));
}
function tokenSimilarity(left, right) {
    if (!left || !right)
        return 0;
    if (left === right)
        return 1;
    const leftTokens = new Set(left.split(/\s+/).filter(Boolean));
    const rightTokens = new Set(right.split(/\s+/).filter(Boolean));
    let shared = 0;
    for (const token of leftTokens)
        if (rightTokens.has(token))
            shared += 1;
    return (2 * shared) / (leftTokens.size + rightTokens.size);
}
function artistTitlePair(value) {
    const parts = value.split(/\s+[-\u2013\u2014|]\s+/);
    return parts.length < 2 ? null : [normalizeTrackIdentity(parts[0]), normalizeTrackIdentity(parts.slice(1).join(" "))];
}
function similarTrackTitles(leftInput, rightInput) {
    const left = normalizeTrackIdentity(leftInput);
    const right = normalizeTrackIdentity(rightInput);
    if (!left || !right)
        return false;
    if (left === right || tokenSimilarity(left, right) >= 0.88)
        return true;
    const leftPair = artistTitlePair(leftInput);
    const rightPair = artistTitlePair(rightInput);
    if (!leftPair || !rightPair)
        return false;
    const direct = [tokenSimilarity(leftPair[0], rightPair[0]), tokenSimilarity(leftPair[1], rightPair[1])];
    const reversed = [tokenSimilarity(leftPair[0], rightPair[1]), tokenSimilarity(leftPair[1], rightPair[0])];
    return [direct, reversed].some(([first, second]) => first >= 0.78 && second >= 0.78 && (first + second) / 2 >= 0.88);
}
export function getMusicLibraryRoot() {
    return path.resolve(process.env.MUSIC_LIBRARY_PATH || "data/music-library");
}
function parseManifest(value) {
    if (Array.isArray(value))
        return value;
    if (typeof value === "object" && value !== null && "tracks" in value && Array.isArray(value.tracks)) {
        return value.tracks;
    }
    throw new Error("Music manifest must be a JSON array or an object with a tracks array.");
}
export class ExternalStorageProvider {
    root;
    manifestUrl;
    id = "external-storage";
    cachedFiles = [];
    indexedAt = 0;
    pendingIndex = null;
    constructor(root = getMusicLibraryRoot(), manifestUrl = process.env.MUSIC_LIBRARY_INDEX_URL?.trim()) {
        this.root = root;
        this.manifestUrl = manifestUrl;
    }
    async resolve(query, signal) {
        if (signal?.aborted)
            throw signal.reason;
        const files = await this.getIndex();
        if (signal?.aborted)
            throw signal.reason;
        if (query.startsWith("external-track:")) {
            let key;
            try {
                key = decodeURIComponent(query.slice("external-track:".length));
            }
            catch {
                throw new Error("Track external tidak ditemukan di koleksi musik.");
            }
            const selected = files.find((file) => this.identity(file) === key);
            if (!selected)
                throw new Error("Track external tidak ditemukan di koleksi musik.");
            return this.resolveFile(selected, signal);
        }
        const normalizedQuery = normalize(query);
        if (!normalizedQuery || /^https?\s/.test(normalizedQuery))
            throw new Error("Track tidak ditemukan di external storage.");
        const tokens = normalizedQuery.split(/\s+/).filter(Boolean);
        const ranked = files
            .map((file) => ({ file, score: this.score(file.normalizedTitle, normalizedQuery, tokens) }))
            .filter((result) => result.score > 0)
            .sort((left, right) => right.score - left.score);
        const match = ranked[0]?.file;
        if (!match)
            throw new Error("Track tidak ditemukan di external storage.");
        return this.resolveFile(match, signal);
    }
    async listLibraryTracks() {
        // Refresh on explicit library playback so recently added files are included.
        const files = await this.refreshIndex();
        const seenIdentity = new Set();
        const seenTitle = new Set();
        const tracks = [];
        for (const file of files) {
            const identity = this.identity(file);
            if (!identity || seenIdentity.has(identity) || !file.normalizedTitle || seenTitle.has(file.normalizedTitle))
                continue;
            seenIdentity.add(identity);
            seenTitle.add(file.normalizedTitle);
            tracks.push({ title: file.title, query: `external-track:${encodeURIComponent(identity)}` });
        }
        return tracks;
    }
    async findSimilarLibraryFile(title, excludePath) {
        const files = await this.refreshIndex();
        const excluded = excludePath ? path.resolve(excludePath) : null;
        const match = files.find((file) => file.absolutePath
            && path.resolve(file.absolutePath) !== excluded
            && similarTrackTitles(title, file.title));
        return match?.absolutePath ? { title: match.title, filePath: match.absolutePath } : null;
    }
    async refreshIndex() {
        if (this.pendingIndex)
            await this.pendingIndex;
        this.cachedFiles = [];
        this.indexedAt = 0;
        return this.getIndex();
    }
    identity(file) {
        if (file.absolutePath)
            return `file:${file.absolutePath}`;
        if (file.mediaUrl)
            return `url:${file.mediaUrl}`;
        return "";
    }
    async resolveFile(match, signal) {
        if (signal?.aborted)
            throw signal.reason;
        if (match.absolutePath) {
            return {
                stream: createReadStream(match.absolutePath),
                title: match.title,
                webpageUrl: `external://${encodeURIComponent(path.relative(this.root, match.absolutePath).replace(/\\/g, "/"))}`,
                durationSeconds: null,
                source: "External storage",
            };
        }
        if (!match.mediaUrl)
            throw new Error("Music manifest entry has no audio URL.");
        const stream = await this.openRemoteStream(match.mediaUrl, signal);
        return {
            stream,
            title: match.title,
            webpageUrl: match.mediaUrl,
            durationSeconds: null,
            source: "External storage URL",
        };
    }
    async openRemoteStream(mediaUrl, signal) {
        if (signal?.aborted)
            throw signal.reason;
        const controller = new AbortController();
        const stop = () => controller.abort(signal?.reason);
        signal?.addEventListener("abort", stop, { once: true });
        const timer = setTimeout(() => controller.abort(new Error("Timed out connecting to external music URL.")), externalRequestTimeoutMs);
        try {
            const response = await fetch(mediaUrl, { signal: controller.signal });
            clearTimeout(timer);
            if (!response.ok) {
                signal?.removeEventListener("abort", stop);
                throw new Error(`External music URL returned HTTP ${response.status}.`);
            }
            if (!response.body) {
                signal?.removeEventListener("abort", stop);
                throw new Error("External music URL returned an empty response.");
            }
            const stream = Readable.fromWeb(response.body);
            const cleanup = () => signal?.removeEventListener("abort", stop);
            stream.once("close", cleanup);
            stream.once("end", cleanup);
            stream.once("error", cleanup);
            return stream;
        }
        catch (error) {
            clearTimeout(timer);
            signal?.removeEventListener("abort", stop);
            throw error;
        }
    }
    score(title, query, tokens) {
        if (title === query)
            return 10_000;
        if (title.includes(query))
            return 5_000 - (title.length - query.length);
        if (tokens.length > 0 && tokens.every((token) => title.split(" ").includes(token))) {
            return 1_000 + tokens.length * 10 - title.length;
        }
        return 0;
    }
    async getIndex() {
        if (Date.now() - this.indexedAt < indexCacheMs)
            return this.cachedFiles;
        if (this.pendingIndex)
            return this.pendingIndex;
        this.pendingIndex = this.buildIndex();
        try {
            this.cachedFiles = await this.pendingIndex;
            this.indexedAt = Date.now();
            return this.cachedFiles;
        }
        finally {
            this.pendingIndex = null;
        }
    }
    async buildIndex() {
        const files = [];
        const visit = async (directory) => {
            let entries;
            try {
                entries = await readdir(directory, { withFileTypes: true });
            }
            catch (error) {
                if (error.code === "ENOENT")
                    return;
                throw error;
            }
            await Promise.all(entries.map(async (entry) => {
                const absolutePath = path.join(directory, entry.name);
                if (entry.isDirectory())
                    return visit(absolutePath);
                if (!entry.isFile() || !supportedExtensions.has(path.extname(entry.name).toLowerCase()))
                    return;
                const title = displayTitle(absolutePath);
                files.push({ absolutePath, title, normalizedTitle: normalize(title) });
            }));
        };
        await visit(this.root);
        if (this.manifestUrl) {
            try {
                files.push(...await this.loadManifest());
            }
            catch (error) {
                const reason = error instanceof Error ? error.message : String(error);
                console.warn(`[Music] Could not load external music manifest (${reason}).`);
                if (files.length === 0)
                    throw error;
            }
        }
        return files;
    }
    async loadManifest() {
        const parsedUrl = new URL(this.manifestUrl);
        if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
            throw new Error("MUSIC_LIBRARY_INDEX_URL must use HTTP or HTTPS.");
        }
        if (parsedUrl.username || parsedUrl.password)
            throw new Error("Do not put credentials in MUSIC_LIBRARY_INDEX_URL.");
        const response = await fetch(parsedUrl, { signal: AbortSignal.timeout(externalRequestTimeoutMs) });
        if (!response.ok)
            throw new Error(`Music manifest returned HTTP ${response.status}.`);
        const contentLength = Number(response.headers.get("content-length"));
        if (Number.isFinite(contentLength) && contentLength > manifestMaxBytes)
            throw new Error("Music manifest exceeds the 2 MiB limit.");
        const body = await response.text();
        if (Buffer.byteLength(body, "utf8") > manifestMaxBytes)
            throw new Error("Music manifest exceeds the 2 MiB limit.");
        const entries = parseManifest(JSON.parse(body)).slice(0, maxManifestTracks);
        const files = [];
        for (const entry of entries) {
            if (typeof entry.title !== "string" || !entry.title.trim() || typeof entry.url !== "string")
                continue;
            try {
                const mediaUrl = new URL(entry.url);
                if ((mediaUrl.protocol !== "https:" && mediaUrl.protocol !== "http:") || mediaUrl.username || mediaUrl.password)
                    continue;
                const title = entry.title.trim().slice(0, 300);
                files.push({ title, normalizedTitle: normalize(title), mediaUrl: mediaUrl.toString() });
            }
            catch {
                // Skip malformed track URLs and keep valid manifest entries.
            }
        }
        console.info(`[Music] Loaded ${files.length} external track(s) from URL manifest.`);
        return files;
    }
}
export const externalMusicLibrary = new ExternalStorageProvider();
