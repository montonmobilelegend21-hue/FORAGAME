import { ApplicationIntegrationType, ChannelType, EmbedBuilder, InteractionContextType, MessageFlags, SlashCommandBuilder } from "discord.js";
import { musicPanels } from "./now-playing-panel.js";
import { externalMusicLibrary } from "./external-storage-provider.js";
import { musicPlayers } from "./voice-player.js";
function shuffle(items) {
    for (let index = items.length - 1; index > 0; index -= 1) {
        const swapIndex = Math.floor(Math.random() * (index + 1));
        [items[index], items[swapIndex]] = [items[swapIndex], items[index]];
    }
    return items;
}
function statusPanel(detail) {
    return new EmbedBuilder()
        .setColor(0x5865f2)
        .setTitle("Memindai external music")
        .setDescription(detail);
}
export const externalMusicCommand = {
    data: new SlashCommandBuilder()
        .setName("extern")
        .setDescription("Putar musik dari external storage")
        .setContexts(InteractionContextType.Guild)
        .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
        .addSubcommand((subcommand) => subcommand
        .setName("play")
        .setDescription("Putar semua lagu external secara acak tanpa pengulangan")),
    execute: async (interaction) => {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const guild = interaction.guild;
        if (!guild) {
            await interaction.editReply("Command ini hanya tersedia di server.");
            return;
        }
        try {
            const member = await guild.members.fetch(interaction.user.id);
            const channel = member.voice.channel;
            if (!channel || (channel.type !== ChannelType.GuildVoice && channel.type !== ChannelType.GuildStageVoice)) {
                await interaction.editReply("Masuk ke voice channel terlebih dahulu.");
                return;
            }
            const player = musicPlayers.get(guild.id);
            const conflict = player.channelConflict(channel.id);
            if (conflict) {
                await interaction.editReply(conflict);
                return;
            }
            await interaction.editReply({ embeds: [statusPanel("Membaca file musik di `MUSIC_LIBRARY_PATH`...")] });
            const tracks = await externalMusicLibrary.listLibraryTracks();
            if (tracks.length === 0) {
                await interaction.editReply("Belum ada file musik yang didukung di external storage. Periksa `MUSIC_LIBRARY_PATH` dan format file audio.");
                return;
            }
            const shuffledTracks = shuffle(tracks);
            let panelPosted = false;
            let panelError = "";
            const replyToPlayer = async () => { await musicPanels.refresh(guild.id); };
            if (channel.isSendable()) {
                try {
                    await musicPanels.showLoadingInChannel(channel, player, `External · ${shuffledTracks.length} lagu diacak`);
                    panelPosted = true;
                }
                catch (error) {
                    panelError = error instanceof Error ? error.message : String(error);
                    console.warn("Could not post the external music player panel in the voice channel.", error);
                }
            }
            if (!panelPosted && interaction.channel?.isSendable()) {
                try {
                    await musicPanels.showLoadingInChannel(interaction.channel, player, `External · ${shuffledTracks.length} lagu diacak`);
                    panelPosted = true;
                }
                catch (error) {
                    panelError = error instanceof Error ? error.message : String(error);
                    console.warn("Could not post the external music player panel in the command channel.", error);
                }
            }
            try {
                await player.playExternalLibrary(shuffledTracks, channel, replyToPlayer);
            }
            catch (error) {
                await musicPanels.showError(guild.id, error instanceof Error ? error.message : "Lagu external tidak dapat diputar.");
                throw error;
            }
            await musicPanels.refresh(guild.id);
            const panelNote = panelPosted ? "Panel pemutar sudah dikirim." : `Panel tidak dapat dikirim${panelError ? `: ${panelError.slice(0, 200)}` : "."}`;
            await interaction.editReply(`🎲 Memutar **${shuffledTracks.length} lagu unik** dari external secara acak, masing-masing satu kali sampai selesai. ${panelNote}`);
        }
        catch (error) {
            const details = error instanceof Error ? error.message : "Kesalahan tidak diketahui.";
            console.error("External music playback failed.", error);
            await interaction.editReply(`Gagal memutar external music: ${details.slice(0, 1000)}`).catch(() => undefined);
        }
    },
};
