import {
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
  VoiceConnectionStatus,
  type AudioPlayer,
  type VoiceConnection,
} from "@discordjs/voice";
import { PermissionFlagsBits, type BaseGuildVoiceChannel, type Message } from "discord.js";
import { spawn, type ChildProcess } from "node:child_process";
import { prisma } from "../../database/client.js";
import type { MusicAudioProvider, ResolvedAudio } from "./audio-provider.js";
import { ExternalSpotifyYouTubeProvider } from "./fallback-provider.js";
import type { ExternalLibraryTrack } from "./external-storage-provider.js";

interface PlaylistEntry { query: string; title: string; url: string }
interface LoopPlaylist { name: string; entries: PlaylistEntry[]; loop?: boolean }
interface ActiveTrack extends PlaylistEntry { durationSeconds: number | null; source?: string; spotifyUrl?: string }

export class GuildMusicPlayer {
  private connection: VoiceConnection | null = null;
  private audioPlayer: AudioPlayer;
  private ffmpeg: ChildProcess | null = null;
  private audioSource: ResolvedAudio["stream"] | null = null;
  private playlists: Array<LoopPlaylist & { sourceUrl?: string }> = [];
  private readonly trackQueue: string[] = [];
  private playlistIndex = 0;
  private trackIndex = 0;
  private running = false;
  private playlistMode = false;
  private loopAllPlaylists = false;
  private currentTrack: ActiveTrack | null = null;
  private paused = false;
  private generation = 0;
  private playAbort: AbortController | null = null;
  private suppressIdleTransition = false;
  private voiceRecovery: Promise<void> | null = null;
  private resumeAfterVoiceRecovery = false;
  private playbackOffsetMs = 0;
  private playbackStartedAtMs = 0;
  private trackAbortRetries = 0;
  private currentTrackQueued = false;
  private voiceChannel: BaseGuildVoiceChannel | null = null;

  constructor(private readonly provider: MusicAudioProvider = new ExternalSpotifyYouTubeProvider()) {
    this.audioPlayer = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Pause } });
    this.audioPlayer.on("error", (error: Error) => console.error(`[Music] Audio player: ${error.message}`));
    this.audioPlayer.on(AudioPlayerStatus.Idle, () => {
      if (this.suppressIdleTransition || !this.running || this.paused) return;
      this.advanceAfterTrack();
    });
  }

  async join(channel: BaseGuildVoiceChannel): Promise<void> {
    const channelConflict = this.channelConflict(channel.id);
    if (channelConflict) throw new Error(channelConflict);
    if (this.connection && this.voiceChannel?.id === channel.id) return;
    await this.leave();
    const botMember = channel.guild.members.me ?? await channel.guild.members.fetchMe();
    const permissions = channel.permissionsFor(botMember);
    if (!permissions?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect, PermissionFlagsBits.Speak])) {
      throw new Error("Bot perlu izin View Channel, Connect, dan Speak di voice channel.");
    }
    this.voiceChannel = channel;
    this.connection = joinVoiceChannel({
      channelId: channel.id,
      guildId: channel.guild.id,
      adapterCreator: channel.guild.voiceAdapterCreator,
      selfDeaf: true,
    });
    const connection = this.connection;
    connection.subscribe(this.audioPlayer);
    connection.on("error", (error: Error) => {
      console.error(`[Music] Voice connection error (${error.name}): ${error.message}`);
    });
    connection.on(VoiceConnectionStatus.Ready, () => {
      if (this.connection !== connection || !this.resumeAfterVoiceRecovery) return;
      this.resumeAfterVoiceRecovery = false;
      this.resume();
    });
    connection.on(VoiceConnectionStatus.Disconnected, () => {
      if (this.connection !== connection) return;
      if (this.audioPlayer.state.status === AudioPlayerStatus.Playing) {
        this.resumeAfterVoiceRecovery = this.pause();
      }
      if (this.voiceRecovery) return;
      this.voiceRecovery = this.recoverVoiceConnection(connection).finally(() => {
        this.voiceRecovery = null;
      });
    });
    try {
      await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
    } catch {
      if (this.connection === connection) {
        connection.destroy();
        this.connection = null;
        this.voiceChannel = null;
      }
      throw new Error("Bot gagal tersambung ke voice channel. Periksa izin Connect dan koneksi Discord.");
    }
  }

  async play(query: string, channel: BaseGuildVoiceChannel, reply: (content: string) => Promise<unknown>): Promise<number | null> {
    // Join first: join() may leave an old connection, and leave() stops the
    // player. Starting the resolver before joining would abort its signal.
    await this.join(channel);
    if (this.running) {
      this.trackQueue.push(query);
      await reply(`➕ Ditambahkan ke antrean (#${this.trackQueue.length})`);
      return this.trackQueue.length;
    }
    this.trackQueue.length = 0;
    this.running = false;
    this.playlistMode = false;
    this.loopAllPlaylists = false;
    this.stopCurrent();
    const generation = this.generation;
    this.running = true;
    this.paused = false;
    const abort = new AbortController();
    this.playAbort = abort;
    try {
      const resolved = await this.provider.resolve(query, abort.signal);
      if (generation !== this.generation || !this.running) return null;
      this.currentTrack = { query, title: resolved.title, url: resolved.webpageUrl, durationSeconds: resolved.durationSeconds, ...(resolved.source ? { source: resolved.source } : {}), ...(resolved.spotifyUrl ? { spotifyUrl: resolved.spotifyUrl } : {}) };
      this.currentTrackQueued = false;
      await this.startAudio(resolved);
      this.playbackOffsetMs = 0;
      this.playbackStartedAtMs = Date.now();
      try { await reply(`▶️ Memutar **${resolved.title}**`); }
      catch (error) { console.warn("[Music] Could not create the now-playing panel.", error); }
    } catch (error) {
      if (generation === this.generation) {
        this.running = false;
        this.playAbort?.abort();
        this.playAbort = null;
        this.disposeAudioPipeline();
        this.currentTrack = null;
        throw error;
      }
    }
    return null;
  }

  async playPlaylist(index: number, channel: BaseGuildVoiceChannel, reply: (content: string) => Promise<unknown>): Promise<void> {
    await this.loadPlaylists(channel.guild.id);
    const playlist = this.playlists[index];
    if (!playlist || playlist.entries.length === 0) throw new Error("Playlist tidak ditemukan atau belum memiliki item.");
    await this.join(channel);
    this.trackQueue.length = 0;
    this.running = false;
    this.stopCurrent();
    this.playlistIndex = index;
    this.trackIndex = 0;
    this.running = true;
    this.playlistMode = true;
    this.loopAllPlaylists = true;
    this.paused = false;
    await this.playCurrent(false, reply, true);
  }

  async playPlaylistUrl(query: string, channel: BaseGuildVoiceChannel, reply: (content: string) => Promise<unknown>): Promise<void> {
    if (!this.provider.resolvePlaylist) throw new Error("Provider audio ini belum mendukung playlist.");
    // join() can call leave(), which stops playback and aborts the active
    // controller. Complete it before creating the playlist resolver signal.
    await this.join(channel);
    this.trackQueue.length = 0;
    this.running = false;
    this.playlistMode = false;
    this.loopAllPlaylists = false;
    this.stopCurrent();
    this.running = true;
    this.paused = false;
    const abort = new AbortController();
    this.playAbort = abort;
    try {
      const playlist = await this.provider.resolvePlaylist(query, abort.signal);
      if (abort.signal.aborted || !this.running) return;
      // Playlist extraction is complete. Do not let playCurrent abort the
      // playlist controller when it creates the first track's controller.
      if (this.playAbort === abort) this.playAbort = null;
      this.playlists = [{
        name: playlist.title,
        sourceUrl: playlist.webpageUrl,
        loop: false,
        entries: playlist.tracks.map((track) => ({
          query: track.webpageUrl,
          title: track.title,
          url: track.webpageUrl,
        })),
      }];
      this.playlistIndex = 0;
      this.trackIndex = 0;
      this.playlistMode = true;
      await this.playCurrent(false, reply, true);
    } catch (error) {
      if (this.playAbort === abort) {
        this.running = false;
        abort.abort();
        this.playAbort = null;
        this.disposeAudioPipeline();
      }
      throw error;
    }
  }

  async playExternalLibrary(tracks: ExternalLibraryTrack[], channel: BaseGuildVoiceChannel, reply: (content: string) => Promise<unknown>): Promise<void> {
    if (tracks.length === 0) throw new Error("Folder external storage belum memiliki file musik yang didukung.");
    await this.join(channel);
    this.trackQueue.length = 0;
    this.running = false;
    this.playlistMode = false;
    this.loopAllPlaylists = false;
    this.stopCurrent();
    this.playlists = [{
      name: `External · Acak (${tracks.length} lagu)`,
      sourceUrl: "external://library",
      loop: false,
      entries: tracks.map((track) => ({ query: track.query, title: track.title, url: track.query })),
    }];
    this.playlistIndex = 0;
    this.trackIndex = 0;
    this.currentTrackQueued = false;
    this.running = true;
    this.playlistMode = true;
    this.paused = false;
    await this.playCurrent(false, reply, true);
  }

  addPlaylist(name: string, sourceUrl: string, tracks: ResolvedAudio[]): void {
    if (this.playlists.some((playlist) => playlist.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
      throw new Error("Nama playlist itu sudah dipakai di server ini.");
    }
    this.playlists.push({ name, entries: tracks.map((track) => ({ query: track.webpageUrl, title: track.title, url: track.webpageUrl })) });
    void sourceUrl;
  }

  async loadPlaylists(guildId: string): Promise<void> {
    const records = await prisma.musicPlaylist.findMany({ where: { guildId }, orderBy: { position: "asc" } });
    this.playlists = records.map((record) => ({
      name: record.name,
      sourceUrl: record.sourceUrl,
      entries: (JSON.parse(record.tracksJson) as Array<{ title: string; url: string }>).map((track) => ({
        query: track.url,
        title: track.title,
        url: track.url,
      })),
    }));
  }

  getPlaylists(): ReadonlyArray<LoopPlaylist> { return this.playlists; }
  get nowPlaying(): ActiveTrack | null { return this.currentTrack; }
  get isPlaying(): boolean { return this.running; }
  get isPaused(): boolean { return this.paused; }
  get activePlaylistName(): string | null { return this.playlistMode ? this.playlists[this.playlistIndex]?.name ?? null : null; }
  get playlistNavigationInfo(): { name: string; playlistIndex: number; playlistCount: number; trackIndex: number; trackCount: number } | null {
    if (!this.playlistMode) return null;
    const playlist = this.playlists[this.playlistIndex];
    return playlist ? {
      name: playlist.name,
      playlistIndex: this.playlistIndex,
      playlistCount: this.playlists.length,
      trackIndex: this.trackIndex,
      trackCount: playlist.entries.length,
    } : null;
  }
  get playbackPositionSeconds(): number {
    const elapsed = this.playbackStartedAtMs > 0 ? Date.now() - this.playbackStartedAtMs : 0;
    const duration = this.currentTrack?.durationSeconds;
    const position = Math.floor((this.playbackOffsetMs + elapsed) / 1000);
    return duration === null || duration === undefined ? position : Math.min(position, duration);
  }
  get canNavigatePlaylist(): boolean { return this.playlistMode && this.playlists.length > 0; }
  get queuedTrackCount(): number { return this.trackQueue.length; }
  get connectedVoiceChannelId(): string | null { return this.voiceChannel?.id ?? null; }

  channelConflict(requestedChannelId: string): string | null {
    const activeChannelId = this.voiceChannel?.id;
    if (this.running && activeChannelId && activeChannelId !== requestedChannelId) {
      return `Bot sedang memutar musik di <#${activeChannelId}>. Gunakan voice channel itu atau tunggu playback selesai.`;
    }
    return null;
  }

  pause(): boolean {
    if (!this.running || this.paused) return false;
    this.paused = this.audioPlayer.pause();
    if (this.paused) {
      this.playbackOffsetMs += this.playbackStartedAtMs > 0 ? Date.now() - this.playbackStartedAtMs : 0;
      this.playbackStartedAtMs = 0;
    }
    return this.paused;
  }

  resume(): boolean {
    if (!this.running || !this.paused) return false;
    this.paused = !this.audioPlayer.unpause();
    if (!this.paused) this.playbackStartedAtMs = Date.now();
    return !this.paused;
  }

  skip(): boolean {
    if (!this.running) return false;
    if (!this.playlistMode) {
      if (this.trackQueue.length > 0) {
        this.suppressIdleTransition = true;
        this.stopCurrent();
        this.suppressIdleTransition = false;
        this.running = true;
        this.playQueuedTrack();
        return true;
      }
      this.running = false;
      this.stopCurrent();
      return true;
    }
    this.suppressIdleTransition = true;
    this.stopCurrent();
    this.suppressIdleTransition = false;
    this.running = true;
    void this.playCurrent(true).catch((error: unknown) => console.error("[Music] Skipped-track transition failed.", error));
    return true;
  }

  previous(): boolean {
    if (!this.running || !this.canNavigatePlaylist) return false;
    this.suppressIdleTransition = true;
    this.stopCurrent();
    this.suppressIdleTransition = false;
    if (this.trackIndex > 0) {
      this.trackIndex -= 1;
    } else if (this.loopAllPlaylists && this.playlists.length > 1) {
      this.playlistIndex = (this.playlistIndex - 1 + this.playlists.length) % this.playlists.length;
      this.trackIndex = this.playlists[this.playlistIndex]!.entries.length - 1;
    } else {
      this.trackIndex = this.playlists[this.playlistIndex]!.entries.length - 1;
    }
    this.running = true;
    this.playlistMode = true;
    void this.playCurrent(false).catch((error: unknown) => console.error("[Music] Previous-track transition failed.", error));
    return true;
  }

  nextPlaylist(): boolean { return this.navigatePlaylist(1); }

  previousPlaylist(): boolean { return this.navigatePlaylist(-1); }

  private navigatePlaylist(direction: 1 | -1): boolean {
    if (!this.running || !this.playlistMode || this.playlists.length < 2) return false;
    this.suppressIdleTransition = true;
    this.stopCurrent();
    this.suppressIdleTransition = false;
    this.playlistIndex = (this.playlistIndex + direction + this.playlists.length) % this.playlists.length;
    this.trackIndex = 0;
    this.running = true;
    this.playlistMode = true;
    this.loopAllPlaylists = true;
    void this.playCurrent(false).catch((error: unknown) => console.error("[Music] Playlist navigation failed.", error));
    return true;
  }

  async stop(): Promise<void> {
    this.running = false;
    this.playlistMode = false;
    this.loopAllPlaylists = false;
    this.trackQueue.length = 0;
    this.paused = false;
    this.stopCurrent();
  }

  async leave(): Promise<void> {
    await this.stop();
    this.connection?.destroy();
    this.connection = null;
    this.voiceChannel = null;
  }

  private async playCurrent(advance: boolean, reply?: (content: string) => Promise<unknown>, reportInitialFailure = false): Promise<void> {
    if (!this.running || this.playlists.length === 0) return;
    if (advance && !this.advancePlaylistCursor()) return;
    const playlist = this.playlists[this.playlistIndex]!;
    const entry = playlist.entries[this.trackIndex]!;
    this.playAbort?.abort();
    const generation = ++this.generation;
    const abort = new AbortController();
    this.playAbort = abort;
    try {
      const resolved = await this.provider.resolve(entry.query, abort.signal);
      if (generation !== this.generation || !this.running || abort.signal.aborted) {
        resolved.stream.destroy();
        return;
      }
      this.currentTrack = { ...entry, title: resolved.title, url: resolved.webpageUrl, durationSeconds: resolved.durationSeconds, ...(resolved.source ? { source: resolved.source } : {}), ...(resolved.spotifyUrl ? { spotifyUrl: resolved.spotifyUrl } : {}) };
      await this.startAudio(resolved);
      this.trackAbortRetries = 0;
      this.playbackOffsetMs = 0;
      this.playbackStartedAtMs = Date.now();
      if (reply) {
        try { await reply(`🔁 Memutar **${resolved.title}** dari playlist **${playlist.name}**`); }
        catch (error) { console.warn("[Music] Could not create the now-playing panel.", error); }
      }
    } catch (error) {
      if (generation === this.generation && this.running && !abort.signal.aborted) {
        if (isAbortError(error) && this.trackAbortRetries < 2) {
          this.trackAbortRetries += 1;
          console.warn(`[Music] Retrying aborted stream for ${entry.title} (${this.trackAbortRetries}/2).`);
          setTimeout(() => { void this.playCurrent(false, reply, reportInitialFailure); }, 500).unref();
          return;
        }
        if (isAbortError(error)) {
          this.trackAbortRetries = 0;
          console.error(`[Music] Aborted stream repeatedly for ${entry.title}; moving to next item.`);
        }
        this.trackAbortRetries = 0;
        this.disposeAudioPipeline();
        this.currentTrack = null;
        console.error(`[Music] Skipping unavailable playlist item: ${entry.title}`);
        if (!this.advancePlaylistCursor()) {
          if (reportInitialFailure) throw error;
          return;
        }
        if (reportInitialFailure) throw error;
        setTimeout(() => { void this.playCurrent(false, reply); }, 500).unref();
      }
      // Playlist playback is resilient: a failed item is skipped and the next
      // item is scheduled above. Do not report that as a command failure.
    }
  }

  private advancePlaylistCursor(): boolean {
    const playlist = this.playlists[this.playlistIndex];
    if (!playlist) return false;
    this.trackIndex += 1;
    if (this.trackIndex < playlist.entries.length) return true;
    if (this.loopAllPlaylists) {
      this.playlistIndex = (this.playlistIndex + 1) % this.playlists.length;
      this.trackIndex = 0;
      return true;
    }
    if (playlist.loop === false) {
      this.running = false;
      this.playlistMode = false;
      this.currentTrack = null;
      this.playbackOffsetMs = 0;
      this.playbackStartedAtMs = 0;
      return false;
    }
    this.trackIndex = 0;
    return true;
  }

  private advanceAfterTrack(): void {
    if (this.trackQueue.length > 0) {
      void this.playQueuedTrack();
      return;
    }
    if (this.playlistMode) {
      this.currentTrackQueued = false;
      void this.playCurrent(true).catch((error: unknown) => console.error("[Music] Track transition failed.", error));
      return;
    }
    this.running = false;
    this.currentTrack = null;
    this.currentTrackQueued = false;
    this.playbackOffsetMs = 0;
    this.playbackStartedAtMs = 0;
  }

  private async playQueuedTrack(): Promise<void> {
    const query = this.trackQueue.shift();
    if (!query || !this.running) return;
    this.currentTrackQueued = true;
    const generation = ++this.generation;
    this.playAbort?.abort();
    const abort = new AbortController();
    this.playAbort = abort;
    try {
      const resolved = await this.provider.resolve(query, abort.signal);
      if (generation !== this.generation || !this.running || abort.signal.aborted) {
        resolved.stream.destroy();
        return;
      }
      this.currentTrack = { query, title: resolved.title, url: resolved.webpageUrl, durationSeconds: resolved.durationSeconds, ...(resolved.source ? { source: resolved.source } : {}), ...(resolved.spotifyUrl ? { spotifyUrl: resolved.spotifyUrl } : {}) };
      await this.startAudio(resolved);
      this.playbackOffsetMs = 0;
      this.playbackStartedAtMs = Date.now();
    } catch (error) {
      if (generation !== this.generation || !this.running || abort.signal.aborted) return;
      console.error(`[Music] Queued track failed (${query}):`, error);
      this.currentTrack = null;
      this.advanceAfterTrack();
    }
  }

  private async startAudio(resolved: ResolvedAudio): Promise<void> {
    this.disposeAudioPipeline();
    const ffmpeg = spawn(process.env.FFMPEG_PATH || "ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-i", "pipe:0", "-vn", "-ac", "2", "-ar", "48000", "-c:a", "libopus", "-b:a", "128k", "-f", "ogg", "pipe:1",
    ], { stdio: ["pipe", "pipe", "pipe"] });
    this.ffmpeg = ffmpeg;
    this.audioSource = resolved.stream;
    let ffmpegStderr = "";
    ffmpeg.stderr?.setEncoding("utf8");
    ffmpeg.stderr?.on("data", (chunk: string) => {
      ffmpegStderr = `${ffmpegStderr}${chunk}`.slice(-4000);
    });
    ffmpeg.once("error", (error) => {
      console.error(`[Music] Could not start FFmpeg (${error.message}).`);
    });
    ffmpeg.stdin?.once("error", (error) => {
      if ((error as NodeJS.ErrnoException).code !== "EPIPE") console.error(`[Music] FFmpeg input failed (${error.message}).`);
    });
    resolved.stream.once("error", (error) => {
      console.error(`[Music] YouTube stream failed (${error.message}).`);
      ffmpeg.kill();
    });
    resolved.stream.pipe(ffmpeg.stdin!);
    ffmpeg.once("close", (code) => {
      if (code && this.running) {
        const details = ffmpegStderr.trim().slice(-1200);
        console.warn(`[Music] FFmpeg exited with ${code}.${details ? ` ${details}` : ""}`);
      }
      if (this.ffmpeg === ffmpeg) {
        this.ffmpeg = null;
        this.audioSource?.destroy();
        this.audioSource = null;
      }
    });
    this.audioPlayer.play(createAudioResource(ffmpeg.stdout!, { inputType: StreamType.OggOpus }));
    try {
      await entersState(this.audioPlayer, AudioPlayerStatus.Playing, 20_000);
    } catch {
      this.disposeAudioPipeline();
      throw new Error("Audio tidak mulai diputar. Periksa koneksi YouTube, yt-dlp, dan FFmpeg; bot harus memiliki izin Speak.");
    }
  }

  private stopCurrent(): void {
    this.generation += 1;
    this.playAbort?.abort();
    this.playAbort = null;
    this.audioPlayer.stop(true);
    this.disposeAudioPipeline();
    this.currentTrack = null;
    this.playbackOffsetMs = 0;
    this.playbackStartedAtMs = 0;
  }

  private disposeAudioPipeline(): void {
    const stream = this.audioSource;
    this.audioSource = null;
    if (stream && !stream.destroyed) stream.destroy();
    const ffmpeg = this.ffmpeg;
    this.ffmpeg = null;
    if (ffmpeg && ffmpeg.exitCode === null && ffmpeg.signalCode === null) ffmpeg.kill();
  }

  private async recoverVoiceConnection(connection: VoiceConnection): Promise<void> {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      if (this.connection !== connection) return;
      const delayMs = Math.min(8_000, 1_000 * (2 ** (attempt - 1)));
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (this.connection !== connection) return;
      if (connection.state.status === VoiceConnectionStatus.Ready) return;
      try {
        if (connection.state.status === VoiceConnectionStatus.Disconnected) connection.rejoin();
        await entersState(connection, VoiceConnectionStatus.Ready, 10_000);
        console.info(`[Music] Voice connection recovered after ${attempt} attempt(s).`);
        return;
      } catch {
        console.warn(`[Music] Voice reconnect attempt ${attempt}/3 did not become ready.`);
      }
    }
    if (this.connection === connection && connection.state.status !== VoiceConnectionStatus.Ready) {
      console.error("[Music] Voice connection is still disconnected; scheduling another recovery window.");
      const retryTimer = setTimeout(() => {
        if (this.connection !== connection || this.voiceRecovery) return;
        this.voiceRecovery = this.recoverVoiceConnection(connection).finally(() => {
          this.voiceRecovery = null;
        });
      }, 30_000);
      retryTimer.unref();
    }
  }
}

export class MusicPlayerManager {
  private readonly players = new Map<string, GuildMusicPlayer>();
  get(guildId: string): GuildMusicPlayer {
    let player = this.players.get(guildId);
    if (!player) { player = new GuildMusicPlayer(); this.players.set(guildId, player); }
    return player;
  }
  async stopAll(): Promise<void> { await Promise.all([...this.players.values()].map((player) => player.leave())); this.players.clear(); }
}

export const musicPlayers = new MusicPlayerManager();

export type MusicMessage = Message;

function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === "AbortError"
    || /operation was aborted|the operation was aborted|aborted/i.test(error.message);
}
