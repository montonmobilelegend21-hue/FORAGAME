import { prisma } from "../../database/client.js";
import { maxPlaylistTracks, YtDlpYouTubeProvider } from "./audio-provider.js";
const provider = new YtDlpYouTubeProvider();
function validateName(nameInput) {
    const name = nameInput.trim();
    if (!name || name.length > 80)
        throw new Error("Nama playlist harus 1 sampai 80 karakter.");
    return name;
}
async function resolvePlaylist(urlInput) {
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
    return { sourceUrl: resolved.webpageUrl, provider: provider.id, tracksJson: JSON.stringify(tracks), trackCount: tracks.length };
}
export async function addPlaylist(guildId, nameInput, urlInput) {
    const name = validateName(nameInput);
    const resolved = await resolvePlaylist(urlInput);
    return prisma.musicPlaylist.create({ data: { guildId, name, sourceUrl: resolved.sourceUrl, provider: resolved.provider, position: await nextPosition(guildId), tracksJson: resolved.tracksJson } });
}
export function listPlaylists(guildId) {
    return prisma.musicPlaylist.findMany({ where: { guildId }, orderBy: { position: "asc" } });
}
export async function editPlaylist(guildId, playlistNumber, nameInput, urlInput) {
    if (nameInput === undefined && urlInput === undefined) {
        throw new Error("Berikan nama baru, link baru, atau keduanya untuk mengedit playlist.");
    }
    const existing = await prisma.musicPlaylist.findFirst({ where: { guildId, position: playlistNumber - 1 } });
    if (!existing)
        throw new Error("Nomor playlist tidak ditemukan. Lihat daftar dengan `/playlist list`.");
    const data = {};
    if (nameInput !== undefined) {
        const name = validateName(nameInput);
        const duplicate = await prisma.musicPlaylist.findFirst({
            where: { guildId, name, id: { not: existing.id } },
            select: { id: true },
        });
        if (duplicate)
            throw new Error(`Playlist dengan nama **${name}** sudah ada.`);
        data.name = name;
    }
    if (urlInput !== undefined) {
        const resolved = await resolvePlaylist(urlInput);
        data.sourceUrl = resolved.sourceUrl;
        data.provider = resolved.provider;
        data.tracksJson = resolved.tracksJson;
    }
    return prisma.musicPlaylist.update({ where: { id: existing.id }, data });
}
export async function deletePlaylist(guildId, playlistNumber) {
    return prisma.$transaction(async (transaction) => {
        const existing = await transaction.musicPlaylist.findFirst({ where: { guildId, position: playlistNumber - 1 } });
        if (!existing)
            throw new Error("Nomor playlist tidak ditemukan. Lihat daftar dengan `/playlist list`.");
        await transaction.musicPlaylist.delete({ where: { id: existing.id } });
        const following = await transaction.musicPlaylist.findMany({
            where: { guildId, position: { gt: existing.position } },
            orderBy: { position: "asc" },
            select: { id: true, position: true },
        });
        for (const playlist of following) {
            await transaction.musicPlaylist.update({
                where: { id: playlist.id },
                data: { position: playlist.position - 1 },
            });
        }
        return existing;
    });
}
async function nextPosition(guildId) {
    const last = await prisma.musicPlaylist.findFirst({ where: { guildId }, orderBy: { position: "desc" }, select: { position: true } });
    return (last?.position ?? -1) + 1;
}
