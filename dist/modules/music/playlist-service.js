import { prisma } from "../../database/client.js";
import { maxPlaylistTracks, YtDlpYouTubeProvider } from "./audio-provider.js";
const provider = new YtDlpYouTubeProvider();
export async function addPlaylist(guildId, nameInput, urlInput) {
    const name = nameInput.trim();
    if (!name || name.length > 80)
        throw new Error("Nama playlist harus 1 sampai 80 karakter.");
    const parsedUrl = new URL(urlInput);
    if (parsedUrl.protocol !== "https:" || !["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com"].includes(parsedUrl.hostname.toLowerCase())) {
        throw new Error("Masukkan link playlist YouTube HTTPS yang valid.");
    }
    if (!parsedUrl.searchParams.has("list"))
        throw new Error("Link harus menunjuk ke playlist YouTube (`?list=...`).");
    const playlistUrl = `https://www.youtube.com/playlist?list=${encodeURIComponent(parsedUrl.searchParams.get("list"))}`;
    const resolved = await provider.resolvePlaylist(playlistUrl);
    const tracks = resolved.tracks.map((track) => ({ title: track.title, url: track.webpageUrl }));
    if (tracks.length === 0)
        throw new Error("Playlist tidak berisi lagu yang bisa dibaca.");
    if (tracks.length >= maxPlaylistTracks) {
        console.warn("[Music] Playlist import reached the current maximum of " + maxPlaylistTracks + " tracks.");
    }
    return prisma.musicPlaylist.create({ data: { guildId, name, sourceUrl: resolved.webpageUrl, provider: provider.id, position: await nextPosition(guildId), tracksJson: JSON.stringify(tracks) } });
}
export function listPlaylists(guildId) {
    return prisma.musicPlaylist.findMany({ where: { guildId }, orderBy: { position: "asc" } });
}
async function nextPosition(guildId) {
    const last = await prisma.musicPlaylist.findFirst({ where: { guildId }, orderBy: { position: "desc" }, select: { position: true } });
    return (last?.position ?? -1) + 1;
}
