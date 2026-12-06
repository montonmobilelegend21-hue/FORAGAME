import { spawn } from "node:child_process";
import { Readable } from "node:stream";

export const maxPlaylistTracks = 500;
export const maxDownloadDurationSeconds = 30 * 60;

export interface ResolvedAudio {
  stream: Readable;
  title: string;
  webpageUrl: string;
  durationSeconds: number | null;
  source?: string;
  spotifyUrl?: string;
}

export interface ResolvedPlaylist {
  title: string;
  webpageUrl: string;
  tracks: Array<{ title: string; webpageUrl: string; durationSeconds: number | null }>;
}

/** Provider boundary: replace this implementation to add another catalog/audio source. */
export interface MusicAudioProvider {
  readonly id: string;
  resolve(query: string, signal?: AbortSignal): Promise<ResolvedAudio>;
  resolvePlaylist?(query: string, signal?: AbortSignal): Promise<ResolvedPlaylist>;
}

export function isYouTubePlaylistUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:"
      && ["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com"].includes(url.hostname.toLowerCase())
      && Boolean(url.searchParams.get("list"));
  } catch {
    return false;
  }
}

export function isSpotifyPlaylistUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:"
      && ["open.spotify.com", "www.open.spotify.com"].includes(url.hostname.toLowerCase())
      && /^\/(?:intl-[a-z]{2}\/)?playlist\/[A-Za-z0-9]+/i.test(url.pathname);
  } catch {
    return false;
  }
}

function cleanDisplayTitle(title: string): string {
  return title
    .replace(/\s*[-–|]\s*(?:official\s+)?(?:lyrics?|lyric\s+video)(?:\s*\([^)]*\))?\s*$/i, "")
    .replace(/\s*\[(?:official\s+)?(?:lyrics?|lyric\s+video)\]\s*/gi, " ")
    .replace(/\s*\((?:official\s+)?(?:lyrics?|lyric\s+video)\)\s*/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function scoreYouTubeResult(title: string): number {
  const normalized = title.toLowerCase();
  let score = 0;
  if (/\blyrics?\b|\blyric video\b/.test(normalized)) score += 10;
  if (/\bofficial audio\b|\baudio only\b/.test(normalized)) score += 7;
  if (/\bvisualizer\b/.test(normalized)) score += 4;
  if (/\bofficial music video\b|\bofficial video\b/.test(normalized)) score -= 8;
  if (/\blive\b|\bcover\b|\b реакция\b/.test(normalized)) score -= 5;
  return score;
}

export class YtDlpYouTubeProvider implements MusicAudioProvider {
  readonly id = "youtube";
  private readonly metadataByUrl = new Map<string, { title: string; webpage_url: string; duration?: number }>();
  constructor(private readonly executable = process.env.YT_DLP_PATH || "yt-dlp") {}

  async inspectVideo(url: string, signal?: AbortSignal): Promise<{ title: string; webpageUrl: string; durationSeconds: number | null }> {
    if (!/^https:\/\/(?:www\.)?(?:youtube\.com|youtu\.be)\//i.test(url)) {
      throw new Error("Masukkan tautan video YouTube HTTPS yang valid.");
    }
    const output = await this.runJson(["--no-warnings", "--no-playlist", "--dump-single-json", url], signal);
    const info = JSON.parse(output) as { title?: string; webpage_url?: string; duration?: number };
    return {
      title: cleanDisplayTitle(info.title?.trim() || "YouTube audio"),
      webpageUrl: info.webpage_url || url,
      durationSeconds: Number.isFinite(info.duration) ? Math.floor(info.duration!) : null,
    };
  }

  async downloadToFile(url: string, outputPath: string, signal?: AbortSignal, onProgress?: (percent: number | null) => void): Promise<{ title: string; webpageUrl: string }> {
    if (!/^https:\/\/(?:www\.)?(?:youtube\.com|youtu\.be)\//i.test(url)) {
      throw new Error("Masukkan tautan video YouTube HTTPS yang valid.");
    }
    const info = await this.inspectVideo(url, signal);
    await new Promise<void>((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      const child = spawn(this.executable, [
        this.proxyArgument, ...this.cookieArguments, "--no-warnings", "--newline", "--progress", "--progress-template", "download:FORABOT_PROGRESS:%(progress._percent_str)s", "--no-playlist",
        "--retries", "10", "--fragment-retries", "10", "--extractor-retries", "3", "--socket-timeout", "30",
        "-f", "bestaudio/best", "-x", "--audio-format", "mp3", "--audio-quality", "0", "-o", outputPath, url,
      ], { stdio: ["ignore", "ignore", "pipe"] });
      let stderr = "";
      child.stderr!.setEncoding("utf8");
      child.stderr!.on("data", (chunk: string) => {
        stderr = `${stderr}${chunk}`.slice(-4000);
        for (const match of chunk.matchAll(/FORABOT_PROGRESS:\s*([0-9]+(?:\.[0-9]+)?)%/g)) onProgress?.(Number(match[1]));
      });
      child.once("error", (error) => reject(new Error(`Could not start yt-dlp (${error.message}). Check YT_DLP_PATH.`)));
      const stop = (): void => { child.kill(); };
      child.once("close", (code) => {
        signal?.removeEventListener("abort", stop);
        if (signal?.aborted) reject(signal.reason);
        else if (code === 0) resolve();
        else reject(new Error(`yt-dlp failed (exit ${String(code)}): ${stderr.trim().slice(-1200) || "no details"}`));
      });
      signal?.addEventListener("abort", stop, { once: true });
    });
    return { title: info.title, webpageUrl: info.webpageUrl };
  }

  private get proxyArgument(): string {
    return `--proxy=${process.env.YT_DLP_PROXY ?? ""}`;
  }

  private get cookieArguments(): string[] {
    const cookiesPath = process.env.YT_DLP_COOKIES?.trim();
    return cookiesPath ? ["--cookies", cookiesPath] : [];
  }

  async resolvePlaylist(input: string, signal?: AbortSignal): Promise<ResolvedPlaylist> {
    if (!isYouTubePlaylistUrl(input)) throw new Error("Masukkan link playlist YouTube HTTPS yang berisi parameter list.");
    const parsed = new URL(input);
    const playlistId = parsed.searchParams.get("list")!;
    // YouTube Mix IDs (RD + video ID) are not viewable through /playlist.
    // yt-dlp can enumerate them when given the seed watch URL instead.
    const playlistUrl = /^RD[A-Za-z0-9_-]{11}$/.test(playlistId)
      ? `https://www.youtube.com/watch?v=${encodeURIComponent(playlistId.slice(2))}&list=${encodeURIComponent(playlistId)}`
      : `https://www.youtube.com/playlist?list=${encodeURIComponent(playlistId)}`;
    const output = await this.runJson([
      "--no-warnings", "--flat-playlist", "--playlist-end", String(maxPlaylistTracks), "--dump-single-json", playlistUrl,
    ], signal);
    const playlist = JSON.parse(output) as {
      title?: string;
      entries?: Array<{ title?: string; url?: string; webpage_url?: string; duration?: number } | null>;
    };
    const tracks = (playlist.entries ?? []).flatMap((entry) => {
      if (!entry) return [];
      const candidate = entry.webpage_url || entry.url;
      if (!candidate) return [];
      const webpageUrl = candidate.startsWith("http")
        ? candidate
        : `https://www.youtube.com/watch?v=${encodeURIComponent(candidate)}`;
      return [{
        title: cleanDisplayTitle(entry.title?.trim() || webpageUrl),
        webpageUrl,
        durationSeconds: Number.isFinite(entry.duration) ? Math.floor(entry.duration!) : null,
      }];
    });
    if (tracks.length === 0) throw new Error("Playlist YouTube kosong atau tidak dapat dibaca.");
    const resolvedTracks = tracks.map((track) => {
      this.metadataByUrl.set(track.webpageUrl, {
        title: track.title,
        webpage_url: track.webpageUrl,
        ...(track.durationSeconds === null ? {} : { duration: track.durationSeconds }),
      });
      return track;
    });
    return {
      title: playlist.title?.trim() || "YouTube Playlist",
      webpageUrl: playlistUrl,
      tracks: resolvedTracks,
    };
  }

  async resolve(query: string, signal?: AbortSignal): Promise<ResolvedAudio> {
    return this.resolveWithSearch(query, signal, true);
  }

  async resolveCatalogMatch(query: string, signal?: AbortSignal): Promise<ResolvedAudio> {
    return this.resolveWithSearch(query, signal, false);
  }

  private async resolveWithSearch(query: string, signal: AbortSignal | undefined, preferLyrics: boolean): Promise<ResolvedAudio> {
    const found = await this.findVideo(query, signal, preferLyrics);
    const info = found.title
      ? found
      : this.metadataByUrl.get(found.url)
        ?? JSON.parse(await this.runJson(["--no-warnings", "--no-playlist", "--dump-single-json", found.url], signal)) as { title?: string; webpage_url?: string; duration?: number };
    const stream = this.spawnAudioStream(found.url, signal);
    return {
      stream,
      title: cleanDisplayTitle(info.title?.trim() || "Unknown title"),
      webpageUrl: info.webpage_url || found.url,
      durationSeconds: Number.isFinite(info.duration) ? Math.floor(info.duration!) : null,
      source: "YouTube",
    };
  }

  private async findVideo(query: string, signal?: AbortSignal, preferLyrics = true): Promise<{ url: string; title?: string; webpage_url?: string; duration?: number }> {
    if (/^https:\/\/(?:www\.)?(?:youtube\.com|youtu\.be)\//i.test(query)) return { url: query };
    const searchQuery = !preferLyrics || /\blyrics?\b/i.test(query) ? query : `${query} lyrics`;
    const output = await this.runJson(["--no-warnings", "--flat-playlist", "--dump-single-json", `ytsearch5:${searchQuery}`], signal);
    const result = JSON.parse(output) as { entries?: Array<{ webpage_url?: string; url?: string; title?: string; duration?: number } | null> };
    const entry = result.entries
      ?.filter((candidate): candidate is NonNullable<typeof candidate> => Boolean(candidate && (candidate.webpage_url || candidate.url)))
      .sort((left, right) => scoreYouTubeResult(right.title || "") - scoreYouTubeResult(left.title || ""))[0];
    const candidate = entry?.webpage_url || entry?.url;
    if (!candidate) throw new Error("No YouTube result was found.");
    if (/^https:\/\//i.test(candidate)) {
      const parsed = new URL(candidate);
      if (["youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be"].includes(parsed.hostname.toLowerCase())) {
        return { url: candidate, ...(entry?.title ? { title: entry.title } : {}), ...(entry?.duration ? { duration: entry.duration } : {}), ...(entry?.webpage_url ? { webpage_url: entry.webpage_url } : {}) };
      }
      throw new Error("YouTube search returned an unsupported video URL.");
    }
    if (!/^[A-Za-z0-9_-]{6,}$/.test(candidate)) throw new Error("YouTube search returned an invalid video ID.");
    return {
      url: `https://www.youtube.com/watch?v=${encodeURIComponent(candidate)}`,
      ...(entry?.title ? { title: entry.title } : {}),
      ...(entry?.duration ? { duration: entry.duration } : {}),
    };
  }

  private spawnAudioStream(url: string, signal?: AbortSignal): Readable {
    if (signal?.aborted) throw signal.reason;
    const child = spawn(this.executable, [
      this.proxyArgument, ...this.cookieArguments, "--no-warnings", "--no-progress", "--no-playlist",
      "--retries", "10", "--fragment-retries", "10", "--extractor-retries", "3", "--socket-timeout", "30",
      // Some YouTube clients expose only a progressive audio+video format.
      // Prefer audio-only, but fall back to the best combined stream; FFmpeg
      // downstream already extracts/transcodes its audio.
      "-f", "bestaudio/best", "-o", "-", url,
    ], { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    let outputBytes = 0;
    let loggedStreamHeader = false;
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => { stderr = `${stderr}${chunk}`.slice(-4000); });
    child.stdout.on("data", (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (!loggedStreamHeader) {
        loggedStreamHeader = true;
        console.info(`[Music] yt-dlp stream header: ${chunk.subarray(0, 16).toString("hex")}`);
      }
    });
    child.once("error", (error) => {
      child.stdout.destroy(new Error(`Could not start yt-dlp (${error.message}). Install yt-dlp and ensure it is on PATH.`));
    });
    // Keep an error listener attached even before FFmpeg pipes this stream.
    child.stdout.on("error", () => {});
    child.once("close", (code) => {
      if (code !== 0) {
        const details = stderr.trim().slice(-1200) || "no details";
        console.error(`[Music] yt-dlp audio stream ended (exit ${String(code)}, ${outputBytes} bytes): ${details}`);
        if (!child.stdout.destroyed) {
          child.stdout.destroy(new Error(`yt-dlp audio stream failed (exit ${String(code)}): ${details}`));
        }
      } else if (outputBytes === 0) {
        console.error("[Music] yt-dlp audio stream ended successfully without audio data.");
        if (!child.stdout.destroyed) child.stdout.destroy(new Error("yt-dlp returned an empty audio stream."));
      }
    });
    if (signal) {
      const stop = (): void => { child.kill(); };
      signal.addEventListener("abort", stop, { once: true });
      child.once("close", () => signal.removeEventListener("abort", stop));
    }
    child.stdout.once("close", () => { if (child.exitCode === null) child.kill(); });
    return child.stdout;
  }

  private runJson(args: string[], signal?: AbortSignal): Promise<string> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      const child = spawn(this.executable, [this.proxyArgument, ...this.cookieArguments, ...args], { stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => { stdout += chunk; });
      child.stderr!.setEncoding("utf8");
      child.stderr!.on("data", (chunk: string) => { stderr = `${stderr}${chunk}`.slice(-4000); });
      child.once("error", (error) => reject(new Error(`Could not start yt-dlp (${error.message}). Check YT_DLP_PATH and install yt-dlp.`)));
      const stop = (): void => {
        child.kill();
        const abortError = new Error("Operation was aborted.");
        abortError.name = "AbortError";
        reject(abortError);
      };
      child.once("close", (code) => {
        signal?.removeEventListener("abort", stop);
        if (signal?.aborted) return;
        if (code === 0) resolve(stdout);
        else reject(new Error(`yt-dlp failed (exit ${String(code)}): ${stderr.trim().slice(-1200) || "no details"}`));
      });
      signal?.addEventListener("abort", stop, { once: true });
    });
  }
}
