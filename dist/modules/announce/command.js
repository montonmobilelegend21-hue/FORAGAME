import { ChannelType, EmbedBuilder, InteractionContextType, MessageFlags, PermissionFlagsBits, SlashCommandBuilder } from "discord.js";
export const announceCommand = {
    data: new SlashCommandBuilder()
        .setName("announce")
        .setDescription("Kirim panel pengumuman ke channel server")
        .setContexts(InteractionContextType.Guild)
        .addChannelOption((option) => option
        .setName("channel")
        .setDescription("Channel tujuan pengumuman")
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
        .setRequired(true))
        .addStringOption((option) => option
        .setName("judul")
        .setDescription("Judul panel pengumuman")
        .setMaxLength(256)
        .setRequired(true))
        .addStringOption((option) => option
        .setName("isi")
        .setDescription("Isi pengumuman")
        .setMaxLength(4000)
        .setRequired(true)),
    execute: async (interaction) => {
        const guild = interaction.guild;
        if (!guild) {
            await interaction.reply({ content: "Command ini hanya tersedia di server.", flags: MessageFlags.Ephemeral });
            return;
        }
        const selectedChannel = interaction.options.getChannel("channel", true);
        const channel = await guild.channels.fetch(selectedChannel.id);
        if (!channel || (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement)) {
            await interaction.reply({ content: "Pilih channel teks atau announcement yang valid.", flags: MessageFlags.Ephemeral });
            return;
        }
        const botMember = guild.members.me ?? await guild.members.fetchMe();
        if (!channel.permissionsFor(botMember)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks])) {
            await interaction.reply({ content: "Bot memerlukan izin View Channel, Send Messages, dan Embed Links di channel tujuan.", flags: MessageFlags.Ephemeral });
            return;
        }
        const title = interaction.options.getString("judul", true).trim();
        const body = interaction.options.getString("isi", true).trim();
        if (!title || !body) {
            await interaction.reply({ content: "Judul dan isi pengumuman tidak boleh kosong.", flags: MessageFlags.Ephemeral });
            return;
        }
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
            await channel.send({
                embeds: [new EmbedBuilder()
                        .setColor(0x5865f2)
                        .setTitle(title)
                        .setDescription(body)
                        .setTimestamp()],
                allowedMentions: { parse: [] },
            });
            await interaction.editReply(`Panel pengumuman berhasil dikirim ke <#${channel.id}>.`);
        }
        catch (error) {
            console.error("Could not send announcement panel.", error);
            await interaction.editReply("Pengumuman gagal dikirim. Periksa izin bot di channel tujuan.");
        }
    },
};
