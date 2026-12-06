import { maxPlaylistTracks, type ResolvedPlaylist } from "./audio-provider.js";

interface SpotifyTrack {
  name: string;
  artists: Array<{ name: string }>;
  album?: { name?: string };
  external_urls?: { spotify?: string };
}

interface SpotifySearchResponse {
  tracks?: { items?: SpotifyTrack[] };
}

interface SpotifyPlaylistResponse {
  name?: string;
  items?: {
    next?: string | null;
    items?: Array<{ item?: SpotifyTrack | null; track?: SpotifyTrack | null } | null>;
  };
}

interface SpotifyTokenResponse {
  access_token: string;
  expires_in: number;
}

interface SpotifyEmbedResponse {
  title?: string;
  provider_name?: string;
}

/** Uses Spotify catalog metadata to build a precise YouTube audio search. */
export class SpotifyCatalogProvider {
  private cachedToken: { value: string; expiresAt: number } | null = null;
  private pendingToken: Promise<string> | null = null;
  private readonly clientId = process.env.SPOTIFY_CLIENT_ID?.trim();
  private readonly clientSecret = process.env.SPOTIFY_CLIENT_SECRET?.trim();
  private readonly market = (process.env.SPOTIFY_MARKET || "ID").trim().toUpperCase();

  get isConfigured(): boolean {
    return Boolean(this.clientId && this.clientSecret);
  }

  isTrackLink(query: string): boolean {
    return this.getTrackId(query) !== null;
  }

  isPlaylistLink(query: string): boolean {
    try {
      const url = new URL(query);
      return url.protocol === "https:"
        && ["open.spotify.com", "www.open.spotify.com"].includes(url.hostname.toLowerCase())
        && /^\/(?:intl-[a-z]{2}\/)?playlist\/[A-Za-z0-9]+/i.test(url.pathname);
    } catch {
      return false;
    }
  }

  async resolvePlaylist(query: string, signal?: AbortSignal): Promise<ResolvedPlaylist> {
    const playlistId = this.getPlaylistId(query);
    if (!playlistId) throw new Error("Masukkan link playlist Spotify yang valid.");

    // Spotify's public embed page includes the first page of playlist tracks,
    // including algorithmic Radio playlists that the Web API no longer exposes.
    try {
      const embedded = await this.resolvePlaylistFromEmbed(playlistId, signal);
      if (embedded.tracks.length > 0) return embedded;
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      console.info(`[Music] Spotify embed playlist lookup missed; trying the Web API (${error instanceof Error ? error.message : String(error)}).`);
    }
    if (!this.isConfigured) throw new Error("Spotify tidak menampilkan track playlist pada halaman embed, dan Web API memerlukan SPOTIFY_CLIENT_ID serta SPOTIFY_CLIENT_SECRET.");

    const url = new URL(`https://api.spotify.com/v1/playlists/${encodeURIComponent(playlistId)}`);
    url.searchParams.set("market", this.market);
    url.searchParams.set("limit", "100");
    const playlist = await this.apiGet<SpotifyPlaylistResponse>(url, signal);
    const tracks: ResolvedPlaylist["tracks"] = [];
    let next: string | null | undefined = playlist.items?.next;
    const appendItems = (items: SpotifyPlaylistResponse["items"]): void => {
      for (const entry of items?.items ?? []) {
        const track = entry?.item ?? entry?.track;
        const id = track?.external_urls?.spotify?.match(/\/track\/([A-Za-z0-9]+)/i)?.[1];
        if (!track || !id) continue;
        tracks.push({
          title: `${track.name} - ${track.artists.map((artist) => artist.name).filter(Boolean).join(", ")}`,
          webpageUrl: `https://open.spotify.com/track/${id}`,
          durationSeconds: null,
        });
        if (tracks.length >= maxPlaylistTracks) return;
      }
    };
    appendItems(playlist.items);
    while (next && tracks.length < maxPlaylistTracks) {
      const pageUrl = new URL(next);
      if (pageUrl.origin !== "https://api.spotify.com") throw new Error("Spotify returned an invalid playlist page URL.");
      const page = await this.apiGet<SpotifyPlaylistResponse>(pageUrl, signal);
      appendItems(page.items);
      next = page.items?.next;
    }
    if (tracks.length === 0) throw new Error("Playlist Spotify tidak berisi track yang bisa diputar.");
    return {
      title: playlist.name?.trim() || "Spotify Playlist",
      webpageUrl: `https://open.spotify.com/playlist/${playlistId}`,
      tracks,
    };
  }

  private async resolvePlaylistFromEmbed(playlistId: string, signal?: AbortSignal): Promise<ResolvedPlaylist> {
    const embedUrl = `https://open.spotify.com/embed/playlist/${encodeURIComponent(playlistId)}`;
    const response = await fetch(embedUrl, {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; FORAGAME-Music/1.0)" },
      signal: signal ?? AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`Spotify embed returned HTTP ${response.status}.`);
    const html = await response.text();
    const entity = this.parseSpotifyEmbedEntity(html);
    const rawTracks = Array.isArray(entity.trackList) ? entity.trackList : [];
    const tracks = rawTracks.flatMap((value): ResolvedPlaylist["tracks"] => {
      if (!value || typeof value !== "object") return [];
      const track = value as {
        title?: string;
        name?: string;
        uri?: string;
        subtitle?: string;
        artists?: Array<{ name?: string }>;
        duration?: number;
      };
      const trackId = track.uri?.match(/^spotify:track:([A-Za-z0-9]+)/i)?.[1];
      const title = track.title?.trim() || track.name?.trim();
      if (!trackId || !title) return [];
      const artistNames = track.artists?.map((artist) => artist.name?.trim()).filter((name): name is string => Boolean(name));
      const artist = artistNames?.join(", ") || track.subtitle?.trim();
      const durationSeconds = typeof track.duration === "number" && Number.isFinite(track.duration)
        ? Math.floor(track.duration > 10_000 ? track.duration / 1000 : track.duration)
        : null;
      return [{
        title: artist ? `${title} - ${artist}` : title,
        webpageUrl: `https://open.spotify.com/track/${trackId}`,
        durationSeconds,
      }];
    }).slice(0, maxPlaylistTracks);
    return {
      title: typeof entity.name === "string" && entity.name.trim() ? entity.name.trim() : "Spotify Playlist",
      webpageUrl: `https://open.spotify.com/playlist/${playlistId}`,
      tracks,
    };
  }

  private parseSpotifyEmbedEntity(html: string): Record<string, unknown> {
    const scripts = html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi);
    for (const [, attributes = "", rawContent = ""] of scripts) {
      const markers = [...attributes.matchAll(/(?:id|type|data-testid)=["']([^"']+)["']/gi)].map((match) => match[1]?.toLowerCase());
      const marker = markers.find((value) => value && ["__next_data__", "resource", "initial-state"].includes(value));
      if (!marker) continue;
      try {
        const content = marker === "resource" || marker === "initial-state"
          ? Buffer.from(rawContent.trim(), "base64").toString("utf8")
          : rawContent.trim();
        const parsed = JSON.parse(content) as {
          data?: { entity?: Record<string, unknown> };
          props?: { pageProps?: { state?: { data?: { entity?: Record<string, unknown> } } } };
        };
        const entity = parsed.data?.entity ?? parsed.props?.pageProps?.state?.data?.entity;
        if (entity && typeof entity === "object") return entity;
      } catch {
        // Ignore unrelated or malformed bootstrap script tags.
      }
    }
    throw new Error("Spotify embed tidak memuat data playlist yang bisa dibaca.");
  }

  async searchForYouTube(query: string, signal?: AbortSignal): Promise<{ queries: string[]; spotifyUrl?: string }> {
    const trackId = this.getTrackId(query);
    if (trackId) {
      const trackUrl = `https://open.spotify.com/track/${trackId}`;
      if (this.isConfigured) {
        try {
          const track = await this.getTrack(trackId, signal);
          if (track) return this.createMatch(track, trackUrl);
        } catch (error) {
          if (signal?.aborted) throw signal.reason ?? error;
          const reason = error instanceof Error ? error.message : String(error);
          console.warn(`[Music] Spotify track API unavailable; trying Spotify oEmbed (${reason}).`);
        }
      }
      try {
        return await this.getTrackFromOEmbed(trackUrl, signal);
      } catch (error) {
        if (signal?.aborted) throw signal.reason ?? error;
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`Could not read Spotify track metadata from API or oEmbed: ${reason}`);
      }
    }

    if (!this.isConfigured) throw new Error("Spotify text search needs SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET.");
    const track = await this.searchTrack(query, signal);
    if (!track) throw new Error("Spotify did not find a matching track.");
    return this.createMatch(track, track.external_urls?.spotify);
  }

  private createMatch(track: SpotifyTrack, spotifyUrl?: string): { queries: string[]; spotifyUrl?: string } {
    const artists = track.artists.map((artist) => artist.name).filter(Boolean).join(" ");
    const queries = [
      `${track.name} ${artists}`,
      `${track.name} - ${artists}`,
      `${track.name} ${artists} ${track.album?.name ?? ""} official audio`,
    ].map((value) => value.replace(/\s+/g, " ").trim()).filter(Boolean);
    return { queries: [...new Set(queries)], ...(spotifyUrl ? { spotifyUrl } : {}) };
  }

  private async getTrackFromOEmbed(trackUrl: string, signal?: AbortSignal): Promise<{ queries: string[]; spotifyUrl: string }> {
    const url = new URL("https://open.spotify.com/oembed");
    url.searchParams.set("url", trackUrl);
    const response = await fetch(url, { signal: signal ?? AbortSignal.timeout(12_000) });
    if (!response.ok) throw new Error(`Spotify oEmbed returned HTTP ${response.status}.`);
    const embed = await response.json() as SpotifyEmbedResponse;
    if (embed.provider_name !== "Spotify" || !embed.title?.trim()) throw new Error("Spotify oEmbed returned no track title.");
    const title = embed.title.trim()
      .replace(/\s*\|\s*Spotify\s*$/i, "")
      .replace(/\s*[-–—]\s*(?:song and lyrics|song|lagu dan lirik|lagu)\s+(?:by|oleh)\s+.+$/i, "")
      .trim();
    if (!title) throw new Error("Spotify oEmbed returned an unusable track title.");
    return { queries: [`${title} official audio`, title], spotifyUrl: trackUrl };
  }

  private getTrackId(query: string): string | null {
    const uriMatch = query.match(/^spotify:track:([A-Za-z0-9]+)$/i);
    if (uriMatch) return uriMatch[1] ?? null;
    try {
      const url = new URL(query);
      if (url.protocol === "https:" && ["open.spotify.com", "www.open.spotify.com"].includes(url.hostname.toLowerCase())) {
        const match = url.pathname.match(/^\/(?:intl-[a-z]{2}\/)?track\/([A-Za-z0-9]+)/i);
        return match?.[1] ?? null;
      }
    } catch {
      // Plain search phrase.
    }
    return null;
  }

  private getPlaylistId(query: string): string | null {
    try {
      const url = new URL(query);
      if (url.protocol !== "https:" || !["open.spotify.com", "www.open.spotify.com"].includes(url.hostname.toLowerCase())) return null;
      return url.pathname.match(/^\/(?:intl-[a-z]{2}\/)?playlist\/([A-Za-z0-9]+)/i)?.[1] ?? null;
    } catch {
      return null;
    }
  }

  private async searchTrack(query: string, signal?: AbortSignal): Promise<SpotifyTrack | null> {
    for (const searchTerm of [query, `track:${query}`]) {
      const url = new URL("https://api.spotify.com/v1/search");
      url.searchParams.set("q", searchTerm);
      url.searchParams.set("type", "track");
      url.searchParams.set("limit", "5");
      url.searchParams.set("market", this.market);
      const result = await this.apiGet<SpotifySearchResponse>(url, signal);
      const match = result.tracks?.items?.[0];
      if (match) return match;
    }
    return null;
  }

  private async getTrack(trackId: string, signal?: AbortSignal): Promise<SpotifyTrack | null> {
    const url = new URL(`https://api.spotify.com/v1/tracks/${encodeURIComponent(trackId)}`);
    url.searchParams.set("market", this.market);
    return this.apiGet<SpotifyTrack>(url, signal);
  }

  private async apiGet<T>(url: URL, signal?: AbortSignal, retryUnauthorized = true): Promise<T> {
    const token = await this.getAccessToken(signal);
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: signal ?? AbortSignal.timeout(12_000),
    });
    if (response.status === 401 && retryUnauthorized) {
      this.cachedToken = null;
      return this.apiGet<T>(url, signal, false);
    }
    if (!response.ok) {
      const retryAfter = response.headers.get("retry-after");
      const body = await response.text().catch(() => "");
      let apiMessage = "";
      try {
        const errorBody = JSON.parse(body) as { error?: { message?: string } };
        apiMessage = errorBody.error?.message?.trim() ?? "";
      } catch {
        apiMessage = body.trim().slice(0, 200);
      }
      throw new Error(`Spotify API returned HTTP ${response.status}${apiMessage ? `: ${apiMessage}` : ""}${retryAfter ? ` (retry after ${retryAfter}s)` : ""}.`);
    }
    return await response.json() as T;
  }

  private async getAccessToken(signal?: AbortSignal): Promise<string> {
    if (this.cachedToken && this.cachedToken.expiresAt > Date.now() + 30_000) return this.cachedToken.value;
    if (this.pendingToken) return this.pendingToken;
    if (!this.clientId || !this.clientSecret) throw new Error("Set SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET to enable Spotify search.");

    this.pendingToken = (async () => {
      const credentials = Buffer.from(`${this.clientId}:${this.clientSecret}`).toString("base64");
      const response = await fetch("https://accounts.spotify.com/api/token", {
        method: "POST",
        headers: {
          Authorization: `Basic ${credentials}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ grant_type: "client_credentials" }),
        signal: signal ?? AbortSignal.timeout(12_000),
      });
      if (!response.ok) throw new Error(`Spotify token request returned HTTP ${response.status}.`);
      const token = await response.json() as SpotifyTokenResponse;
      this.cachedToken = { value: token.access_token, expiresAt: Date.now() + token.expires_in * 1000 };
      return token.access_token;
    })();
    try {
      return await this.pendingToken;
    } finally {
      this.pendingToken = null;
    }
  }
}
