import { ChannelType, PermissionFlagsBits } from "discord.js";
import { isMissingMusicPlaylistTable, musicMigrationHint } from "./database-errors.js";
import { isYouTubePlaylistUrl } from "./audio-provider.js";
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
                "`?pause`, `?resume`, `?skip`, `?previous` — kontrol playback.",
                "`?stop`, `?leave`, `?nowplaying` / `?np` — hentikan, keluar, atau tampilkan panel.",
                "`/playlist add`, `/playlist list`, `/playlist channel`, `/playlist out` — kelola playlist dan voice channel.",
            ].join("\n"));
            return;
        }
        if (!command || !["play", "p", "skip", "previous", "prev", "pause", "resume", "stop", "leave", "nowplaying", "np"].includes(command))
            return;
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
            const panelReady = voice.isSendable()
                ? panels.showLoadingInChannel(voice, player, query).then(() => { panelPosted = true; }).catch((error) => {
                    const label = error instanceof Error ? error.name : "UnknownError";
                    console.warn(`[Music] Could not send loading panel to the voice channel (${label}).`);
                })
                : Promise.resolve();
            try {
                if (/^\d+$/.test(query)) {
                    await player.playPlaylist(Number(query) - 1, voice, async () => { await panels.refresh(message.guildId); });
                }
                else if (isYouTubePlaylistUrl(query)) {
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
                    await message.reply("Musik diputar, tetapi chat voice channel tidak mendukung kirim panel atau bot tidak memiliki izin Send Messages dan Embed Links di sana.");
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
