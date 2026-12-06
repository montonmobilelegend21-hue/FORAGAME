import { ChannelType, PermissionFlagsBits } from "discord.js";
import { isMissingMusicPlaylistTable, musicMigrationHint } from "./database-errors.js";
import { isSpotifyPlaylistUrl, isYouTubePlaylistUrl } from "./audio-provider.js";
import { externalMusicLibrary } from "./external-storage-provider.js";
import { canRunMessageCommand } from "../command-permissions/store.js";
function shuffle(items) {
    for (let index = items.length - 1; index > 0; index -= 1) {
        const swapIndex = Math.floor(Math.random() * (index + 1));
        [items[index], items[swapIndex]] = [items[swapIndex], items[index]];
    }
    return items;
}
export function createMusicPrefixHandler(players, panels) {
    return async (message) => {
        const [rawCommand, ...args] = message.content.slice(1).trim().split(/\s+/);
        const command = rawCommand?.toLowerCase();
        if (!command || command === "help" || command === "commands") {
            await message.reply([
                "**FORAGAME · MUSIC COMMANDS**",
                "`?play <judul atau link YouTube>` / `?p <judul atau link>` — putar lagu atau antrekan request.",
                "`?play <link playlist YouTube>` — putar playlist satu kali.",
                "`?play <nomor playlist>` — putar playlist tersimpan.",
                "`?play extern` / `?p e` — putar koleksi external secara acak tanpa pengulangan.",
                "`?pause`, `?resume`, `?skip`, `?previous` — kontrol playback.",
                "`?stop`, `?leave`, `?nowplaying` / `?np` — hentikan, keluar, atau tampilkan panel.",
                "`/playlist add`, `/playlist list`, `/playlist channel`, `/playlist out` — kelola playlist dan voice channel.",
            ].join("\n"));
            return;
        }
        if (!command || !["play", "p", "skip", "previous", "prev", "pause", "resume", "stop", "leave", "nowplaying", "np"].includes(command))
            return;
        const permissionCommand = command === "p" ? "?play"
            : command === "prev" ? "?previous"
                : command === "np" ? "?nowplaying"
                    : `?${command}`;
        if (!await canRunMessageCommand(message, permissionCommand)) {
            await message.reply("Kamu tidak memiliki permission untuk menggunakan command ini di channel tersebut.");
            return;
        }
        if (!message.member?.permissions.has(PermissionFlagsBits.Connect)) {
            await message.reply("Kamu perlu izin Connect di voice channel.");
            return;
        }
        const player = players.get(message.guildId);
        if (command === "play" || command === "p") {
            const query = args.join(" ");
            if (!query) {
                await message.reply("Gunakan `?play <judul atau link YouTube>`.");
                return;
            }
            const voice = message.member.voice.channel;
            if (!voice || (voice.type !== ChannelType.GuildVoice && voice.type !== ChannelType.GuildStageVoice)) {
                await message.reply("Masuk ke voice channel dulu.");
                return;
            }
            const channelConflict = player.channelConflict(voice.id);
            if (channelConflict) {
                await message.reply(channelConflict);
                return;
            }
            let panelPosted = false;
            let panelFailure = "";
            const panelReady = (async () => {
                if (voice.isSendable()) {
                    try {
                        await panels.showLoadingInChannel(voice, player, query);
                        panelPosted = true;
                        return;
                    }
                    catch (error) {
                        const details = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
                        panelFailure = details;
                        console.warn(`[Music] Could not send loading panel to the voice channel (${details}); trying the command channel.`);
                    }
                }
                if (message.channel.isSendable() && message.channel.id !== voice.id) {
                    try {
                        await panels.showLoadingInChannel(message.channel, player, query);
                        panelPosted = true;
                    }
                    catch (error) {
                        const details = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
                        panelFailure = details;
                        console.warn(`[Music] Could not send loading panel to the command channel (${details}).`);
                    }
                }
            })();
            try {
                if (/^(?:extern|e)$/i.test(query.trim())) {
                    const tracks = await externalMusicLibrary.listLibraryTracks();
                    if (tracks.length === 0)
                        throw new Error("Folder external storage belum memiliki file musik yang didukung.");
                    const shuffledTracks = shuffle(tracks);
                    await player.playExternalLibrary(shuffledTracks, voice, async () => { await panels.refresh(message.guildId); });
                    await message.reply(`🎲 Memutar **${shuffledTracks.length} lagu unik** dari external secara acak, masing-masing satu kali sampai selesai.`);
                }
                else if (/^\d+$/.test(query)) {
                    await player.playPlaylist(Number(query) - 1, voice, async () => { await panels.refresh(message.guildId); });
                }
                else if (isYouTubePlaylistUrl(query) || isSpotifyPlaylistUrl(query)) {
                    await player.playPlaylistUrl(query, voice, async () => { await panels.refresh(message.guildId); });
                }
                else {
                    const queuedPosition = await player.play(query, voice, async () => { await panels.refresh(message.guildId); });
                    if (queuedPosition !== null)
                        await message.reply(`➕ Lagu ditambahkan ke antrean pada posisi **${queuedPosition}**.`);
                }
                await panelReady;
                await panels.refresh(message.guildId);
                if (!panelPosted) {
                    await message.reply(`Musik diputar, tetapi panel gagal dikirim${panelFailure ? ` (${panelFailure.slice(0, 250)})` : ""}.`);
                }
            }
            catch (error) {
                const details = error instanceof Error ? error.message : "Kesalahan tidak diketahui.";
                await panelReady;
                await panels.showError(message.guildId, isMissingMusicPlaylistTable(error) ? musicMigrationHint : details);
                await message.reply(`Tidak bisa memutar lagu: ${details.slice(0, 500)}`);
            }
            return;
        }
        if (command === "skip") {
            await message.reply(player.skip() ? "⏭️ Lagu dilewati." : "Tidak ada lagu yang sedang diputar.");
            await panels.refresh(message.guildId);
            return;
        }
        if (command === "previous" || command === "prev") {
            await message.reply(player.previous() ? "⏮️ Lagu sebelumnya." : "Previous tersedia saat playlist diputar.");
            await panels.refresh(message.guildId);
            return;
        }
        if (command === "pause") {
            await message.reply(player.pause() ? "⏸️ Playback dijeda." : "Playback tidak dapat dijeda.");
            await panels.refresh(message.guildId);
            return;
        }
        if (command === "resume") {
            await message.reply(player.resume() ? "▶️ Playback dilanjutkan." : "Playback tidak sedang dijeda.");
            await panels.refresh(message.guildId);
            return;
        }
        if (command === "stop") {
            await player.stop();
            await message.reply("⏹️ Playback dihentikan.");
            await panels.refresh(message.guildId);
            return;
        }
        if (command === "leave") {
            await player.leave();
            await message.reply("Bot keluar dari voice channel.");
            return;
        }
        const activeVoiceChannelId = player.connectedVoiceChannelId;
        const activeVoiceChannel = activeVoiceChannelId
            ? await message.guild.channels.fetch(activeVoiceChannelId).catch(() => null)
            : null;
        if (activeVoiceChannel?.isSendable())
            await panels.showInChannel(activeVoiceChannel, player);
        else
            await panels.show(message, player);
    };
}
