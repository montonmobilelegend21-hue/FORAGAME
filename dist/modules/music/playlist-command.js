import { ApplicationIntegrationType, ChannelType, InteractionContextType, MessageFlags, PermissionFlagsBits, SlashCommandBuilder } from "discord.js";
import { addPlaylist, deletePlaylist, editPlaylist, listPlaylists } from "./playlist-service.js";
import { isMissingMusicPlaylistTable, musicMigrationHint } from "./database-errors.js";
import { musicPlayers } from "./voice-player.js";
import { musicPanels } from "./now-playing-panel.js";
async function reply(interaction, content) {
    try {
        if (interaction.deferred || interaction.replied)
            await interaction.editReply({ content });
        else
            await interaction.reply({ content, flags: MessageFlags.Ephemeral });
    }
    catch (error) {
        if (isAcknowledgedInteractionError(error))
            return;
        throw error;
    }
}
function isAcknowledgedInteractionError(error) {
    return typeof error === "object" && error !== null && "code" in error && error.code === 40060;
}
function buildPlaylistCommand(name) {
    return new SlashCommandBuilder()
        .setName(name)
        .setDescription("Kelola playlist musik server FORAGAME")
        .setContexts(InteractionContextType.Guild)
        .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
        .addSubcommand((subcommand) => subcommand
        .setName("add")
        .setDescription("Tambahkan playlist YouTube")
        .addStringOption((option) => option.setName("name").setDescription("Nama playlist untuk bot").setMaxLength(80).setRequired(true))
        .addStringOption((option) => option.setName("url").setDescription("Link playlist YouTube").setMaxLength(2048).setRequired(true)))
        .addSubcommand((subcommand) => subcommand
        .setName("edit")
        .setDescription("Ubah nama atau link playlist tersimpan")
        .addIntegerOption((option) => option.setName("playlist").setDescription("Playlist yang akan diubah").setMinValue(1).setAutocomplete(true).setRequired(true))
        .addStringOption((option) => option.setName("name").setDescription("Nama baru (opsional)").setMaxLength(80))
        .addStringOption((option) => option.setName("url").setDescription("Link playlist YouTube baru (opsional)").setMaxLength(2048)))
        .addSubcommand((subcommand) => subcommand
        .setName("delete")
        .setDescription("Hapus playlist tersimpan")
        .addIntegerOption((option) => option.setName("playlist").setDescription("Playlist yang akan dihapus").setMinValue(1).setAutocomplete(true).setRequired(true)))
        .addSubcommand((subcommand) => subcommand.setName("list").setDescription("Lihat playlist server"))
        .addSubcommand((subcommand) => subcommand
        .setName("channel")
        .setDescription("Putar playlist tersimpan di voice channel pilihan")
        .addIntegerOption((option) => option.setName("playlist").setDescription("Cari dan pilih playlist tersimpan").setMinValue(1).setAutocomplete(true).setRequired(true))
        .addChannelOption((option) => option.setName("channel").setDescription("Voice channel tujuan").addChannelTypes(ChannelType.GuildVoice, ChannelType.GuildStageVoice).setRequired(true)))
        .addSubcommand((subcommand) => subcommand
        .setName("out")
        .setDescription("Keluarkan bot dari voice channel pilihan")
        .addChannelOption((option) => option.setName("channel").setDescription("Voice channel tempat bot sedang berada").addChannelTypes(ChannelType.GuildVoice, ChannelType.GuildStageVoice).setRequired(true)));
}
export const musicPlaylistCommand = {
    data: buildPlaylistCommand("playlist"),
    execute: async (interaction) => {
        const guildId = interaction.guildId;
        if (!guildId) {
            await reply(interaction, "Command ini hanya tersedia di server.");
            return;
        }
        try {
            if (interaction.options.getSubcommand() === "add") {
                await interaction.deferReply({ flags: MessageFlags.Ephemeral });
                const playlist = await addPlaylist(guildId, interaction.options.getString("name", true), interaction.options.getString("url", true));
                const trackCount = JSON.parse(playlist.tracksJson).length;
                const limited = trackCount >= 500 ? " (batas impor saat ini: 500 lagu)" : "";
                await interaction.editReply("Playlist **" + playlist.name + "** ditambahkan (" + trackCount + " lagu" + limited + "). Putar dengan `/playlist channel` atau `?play " + (playlist.position + 1) + "`.");
                return;
            }
            if (interaction.options.getSubcommand() === "edit") {
                await interaction.deferReply({ flags: MessageFlags.Ephemeral });
                const playlistNumber = interaction.options.getInteger("playlist", true);
                const name = interaction.options.getString("name") ?? undefined;
                const url = interaction.options.getString("url") ?? undefined;
                const updated = await editPlaylist(guildId, playlistNumber, name, url);
                const tracks = JSON.parse(updated.tracksJson).length;
                await interaction.editReply(`Playlist nomor ${playlistNumber} diperbarui menjadi **${updated.name}** (${tracks} lagu).`);
                return;
            }
            if (interaction.options.getSubcommand() === "delete") {
                await interaction.deferReply({ flags: MessageFlags.Ephemeral });
                const playlistNumber = interaction.options.getInteger("playlist", true);
                const deleted = await deletePlaylist(guildId, playlistNumber);
                await interaction.editReply(`Playlist **${deleted.name}** berhasil dihapus. Nomor playlist setelahnya sudah diperbarui.`);
                return;
            }
            if (interaction.options.getSubcommand() === "channel") {
                await interaction.deferReply({ flags: MessageFlags.Ephemeral });
                const selectedChannel = interaction.options.getChannel("channel", true);
                const target = await interaction.guild.channels.fetch(selectedChannel.id);
                if (!target || (target.type !== ChannelType.GuildVoice && target.type !== ChannelType.GuildStageVoice)) {
                    await interaction.editReply("Pilih voice channel yang valid.");
                    return;
                }
                const requester = await interaction.guild.members.fetch(interaction.user.id);
                if (!target.permissionsFor(requester)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect])) {
                    await interaction.editReply("Kamu perlu izin View Channel dan Connect di voice channel tujuan.");
                    return;
                }
                const index = interaction.options.getInteger("playlist", true) - 1;
                const playlists = await listPlaylists(guildId);
                const selected = playlists[index];
                if (!selected) {
                    await interaction.editReply("Nomor playlist tidak ditemukan. Lihat nomor yang tersedia dengan /playlist list.");
                    return;
                }
                const player = musicPlayers.get(guildId);
                const channelConflict = player.channelConflict(target.id);
                if (channelConflict) {
                    await interaction.editReply(channelConflict);
                    return;
                }
                const panelChannel = interaction.channel;
                if (panelChannel?.isSendable() && "guildId" in panelChannel && panelChannel.guildId === guildId) {
                    try {
                        await musicPanels.showLoadingInChannel(panelChannel, player, selected.name);
                    }
                    catch (error) {
                        console.warn("Could not post the music panel in the command channel.", error);
                    }
                }
                try {
                    await player.playPlaylist(index, target, async () => undefined);
                    await musicPanels.refresh(guildId);
                }
                catch (error) {
                    await musicPanels.showError(guildId, error instanceof Error ? error.message : "Lagu tidak dapat diputar.");
                    throw error;
                }
                await interaction.editReply("▶️ Mulai dari playlist **" + selected.name + "** di <#" + target.id + ">. Setelah itu bot memutar semua playlist tersimpan berurutan dan mengulang dari awal.");
                return;
            }
            if (interaction.options.getSubcommand() === "out") {
                await interaction.deferReply({ flags: MessageFlags.Ephemeral });
                const target = interaction.options.getChannel("channel", true);
                const player = musicPlayers.get(guildId);
                if (player.connectedVoiceChannelId !== target.id) {
                    await interaction.editReply("Bot tidak sedang berada di voice channel yang dipilih.");
                    return;
                }
                await player.leave();
                await interaction.editReply("Bot keluar dari <#" + target.id + ">.");
                return;
            }
            const playlists = await listPlaylists(guildId);
            await reply(interaction, playlists.length
                ? playlists.map((playlist, index) => `**${index + 1}. ${playlist.name}** — ${JSON.parse(playlist.tracksJson).length} lagu\n${playlist.sourceUrl}`).join("\n\n")
                : "Belum ada playlist. Tambahkan dengan `/playlist add`.");
        }
        catch (error) {
            await reply(interaction, isMissingMusicPlaylistTable(error)
                ? musicMigrationHint
                : error instanceof Error ? error.message : "Gagal mengelola playlist.");
        }
    },
    autocomplete: async (interaction) => {
        const subcommand = interaction.options.getSubcommand(false);
        if (!interaction.inGuild() || !["channel", "edit", "delete"].includes(subcommand ?? "")) {
            if (!interaction.responded)
                await interaction.respond([]).catch(() => undefined);
            return;
        }
        let choices = [];
        try {
            const playlists = await listPlaylists(interaction.guildId);
            const focused = interaction.options.getFocused(true);
            const search = String(focused.value).trim().toLocaleLowerCase();
            choices = playlists
                .map((playlist, index) => ({ playlist, index }))
                .filter(({ playlist, index }) => !search
                || playlist.name.toLocaleLowerCase().includes(search)
                || String(index + 1).startsWith(search))
                .slice(0, 25)
                .map(({ playlist, index }) => ({
                name: ((index + 1) + ". " + playlist.name + " (" + JSON.parse(playlist.tracksJson).length + " lagu)").slice(0, 100),
                value: index + 1,
            }));
        }
        catch (error) {
            console.error("Playlist autocomplete failed.", error);
        }
        if (interaction.responded)
            return;
        try {
            await interaction.respond(choices);
        }
        catch (error) {
            if (!isAcknowledgedInteractionError(error))
                console.error("Could not send playlist autocomplete response.", error);
        }
    },
};
