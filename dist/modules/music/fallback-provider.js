import { YtDlpYouTubeProvider } from "./audio-provider.js";
import { externalMusicLibrary } from "./external-storage-provider.js";
import { SpotifyCatalogProvider } from "./spotify-catalog.js";
let loggedMissingSpotifyCredentials = false;
/** Resolves local storage, then Spotify catalog metadata, then YouTube audio. */
export class ExternalSpotifyYouTubeProvider {
    external;
    spotify;
    youtube;
    id = "external-storage-spotify-then-youtube";
    constructor(external = externalMusicLibrary, spotify = new SpotifyCatalogProvider(), youtube = new YtDlpYouTubeProvider()) {
        this.external = external;
        this.spotify = spotify;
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
            console.info(`[Music] External storage miss; trying Spotify catalog next (${reason}).`);
        }
        if (!/^https:\/\/(?:www\.)?(?:youtube\.com|youtu\.be)\//i.test(query)) {
            const isSpotifyTrackLink = this.spotify.isTrackLink(query);
            let spotifyQueries = [];
            let spotifyUrl;
            if (!this.spotify.isConfigured && !loggedMissingSpotifyCredentials) {
                console.warn("[Music] Spotify credentials are missing; skipping Spotify catalog and falling back to YouTube.");
                loggedMissingSpotifyCredentials = true;
            }
            try {
                const match = await this.spotify.searchForYouTube(query, signal);
                spotifyQueries = match.queries;
                spotifyUrl = match.spotifyUrl;
                console.info(`[Music] Spotify matched the track; trying ${spotifyQueries.length} YouTube search variants.`);
            }
            catch (error) {
                if (signal?.aborted)
                    throw signal.reason ?? error;
                if (isSpotifyTrackLink) {
                    const reason = error instanceof Error ? error.message : String(error);
                    throw new Error(`Could not read Spotify track metadata: ${reason}`);
                }
                const reason = error instanceof Error ? error.message : String(error);
                if (this.spotify.isConfigured)
                    console.info(`[Music] Spotify search miss; falling back to YouTube (${reason}).`);
            }
            if (isSpotifyTrackLink && spotifyQueries.length === 0) {
                throw new Error("Spotify did not return track metadata for this link. Check that the track is available in SPOTIFY_MARKET.");
            }
            if (spotifyQueries.length > 0) {
                let lastError;
                for (const searchQuery of spotifyQueries) {
                    try {
                        const audio = await this.youtube.resolveCatalogMatch(searchQuery, signal);
                        return { ...audio, source: "Spotify catalog / YouTube audio", ...(spotifyUrl ? { spotifyUrl } : {}) };
                    }
                    catch (error) {
                        if (signal?.aborted)
                            throw signal.reason ?? error;
                        lastError = error;
                    }
                }
                const reason = lastError instanceof Error ? lastError.message : "No YouTube audio result was found.";
                throw new Error(`Spotify found the track, but YouTube could not find matching audio. Tried: ${spotifyQueries.slice(0, 2).join(" | ")}. ${reason}`);
            }
        }
        return this.youtube.resolve(query, signal);
    }
    resolvePlaylist(query, signal) {
        if (this.spotify.isPlaylistLink(query)) {
            return this.spotify.resolvePlaylist(query, signal).catch((error) => {
                if (signal?.aborted)
                    throw signal.reason ?? error;
                const reason = error instanceof Error ? error.message : String(error);
                if (/HTTP 403/i.test(reason)) {
                    throw new Error("Spotify menolak akses ke isi playlist ini melalui Web API dan halaman embed tidak menyediakan daftar lagunya. Coba playlist Spotify lain atau gunakan playlist YouTube.");
                }
                throw new Error(`Tidak dapat membaca playlist Spotify: ${reason}`);
            });
        }
        return this.youtube.resolvePlaylist(query, signal);
    }
}
