import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import type { MusicAudioProvider, ResolvedAudio } from "./audio-provider.js";

const supportedExtensions = new Set([".mp3", ".m4a", ".aac", ".ogg", ".opus", ".wav", ".flac", ".webm"]);
const indexCacheMs = 30_000;

interface LibraryFile { absolutePath: string; title: string; normalizedTitle: string }

function normalize(value: string): string {
  return value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function displayTitle(filePath: string): string {
  return path.basename(filePath, path.extname(filePath))
    .replace(/\s*[-–|]\s*(?:official\s+)?(?:lyrics?|lyric\s+video)\s*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

export class ExternalStorageProvider implements MusicAudioProvider {
  readonly id = "external-storage";
  private cachedFiles: LibraryFile[] = [];
  private indexedAt = 0;

  constructor(private readonly root = path.resolve(process.env.MUSIC_LIBRARY_PATH || "data/music-library")) {}

  async resolve(query: string, signal?: AbortSignal): Promise<ResolvedAudio> {
    if (signal?.aborted) throw signal.reason;
    const files = await this.getIndex();
    if (signal?.aborted) throw signal.reason;
    const normalizedQuery = normalize(query);
    if (!normalizedQuery || /^https?\s/.test(normalizedQuery)) throw new Error("Track tidak ditemukan di external storage.");
    const tokens = normalizedQuery.split(/\s+/).filter(Boolean);
    const ranked = files
      .map((file) => ({ file, score: this.score(file.normalizedTitle, normalizedQuery, tokens) }))
      .filter((result) => result.score > 0)
      .sort((left, right) => right.score - left.score);
    const match = ranked[0]?.file;
    if (!match) throw new Error("Track tidak ditemukan di external storage.");
    const stream = createReadStream(match.absolutePath);
    return {
      stream: stream as Readable,
      title: match.title,
      webpageUrl: `external://${encodeURIComponent(path.relative(this.root, match.absolutePath).replace(/\\/g, "/"))}`,
      durationSeconds: null,
      source: "External storage",
    };
  }

  private score(title: string, query: string, tokens: string[]): number {
    if (title === query) return 10_000;
    if (title.includes(query)) return 5_000 - (title.length - query.length);
    if (tokens.length > 0 && tokens.every((token) => title.split(" ").includes(token))) {
      return 1_000 + tokens.length * 10 - title.length;
    }
    return 0;
  }

  private async getIndex(): Promise<LibraryFile[]> {
    if (Date.now() - this.indexedAt < indexCacheMs) return this.cachedFiles;
    const files: LibraryFile[] = [];
    const visit = async (directory: string): Promise<void> => {
      let entries;
      try { entries = await readdir(directory, { withFileTypes: true }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
      await Promise.all(entries.map(async (entry) => {
        const absolutePath = path.join(directory, entry.name);
        if (entry.isDirectory()) return visit(absolutePath);
        if (!entry.isFile() || !supportedExtensions.has(path.extname(entry.name).toLowerCase())) return;
        const title = displayTitle(absolutePath);
        files.push({ absolutePath, title, normalizedTitle: normalize(title) });
      }));
    };
    await visit(this.root);
    this.cachedFiles = files;
    this.indexedAt = Date.now();
    return files;
  }
}
