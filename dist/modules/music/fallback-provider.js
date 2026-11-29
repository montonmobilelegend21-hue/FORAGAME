import { YtDlpYouTubeProvider } from "./audio-provider.js";
import { ExternalStorageProvider } from "./external-storage-provider.js";
/** Resolves local/external-library matches first, then falls back to YouTube. */
export class ExternalThenYouTubeProvider {
    external;
    youtube;
    id = "external-storage-then-youtube";
    constructor(external = new ExternalStorageProvider(), youtube = new YtDlpYouTubeProvider()) {
        this.external = external;
        this.youtube = youtube;
    }
    async resolve(query, signal) {
        try {
            return await this.external.resolve(query, signal);
        }
        catch (error) {
            if (signal?.aborted)
                throw signal.reason ?? error;
            const reason = error instanceof Error ? error.message : String(error);
            console.info(`[Music] External storage miss; falling back to YouTube (${reason}).`);
        }
        return this.youtube.resolve(query, signal);
    }
    resolvePlaylist(query, signal) {
        return this.youtube.resolvePlaylist(query, signal);
    }
}
