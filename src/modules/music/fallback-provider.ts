import { YtDlpYouTubeProvider, type MusicAudioProvider, type ResolvedAudio, type ResolvedPlaylist } from "./audio-provider.js";
import { ExternalStorageProvider } from "./external-storage-provider.js";

/** Resolves local/external-library matches first, then falls back to YouTube. */
export class ExternalThenYouTubeProvider implements MusicAudioProvider {
  readonly id = "external-storage-then-youtube";

  constructor(
    private readonly external = new ExternalStorageProvider(),
    private readonly youtube = new YtDlpYouTubeProvider(),
  ) {}

  async resolve(query: string, signal?: AbortSignal): Promise<ResolvedAudio> {
    try {
      return await this.external.resolve(query, signal);
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      const reason = error instanceof Error ? error.message : String(error);
      console.info(`[Music] External storage miss; falling back to YouTube (${reason}).`);
    }
    return this.youtube.resolve(query, signal);
  }

  resolvePlaylist(query: string, signal?: AbortSignal): Promise<ResolvedPlaylist> {
    return this.youtube.resolvePlaylist(query, signal);
  }
}
