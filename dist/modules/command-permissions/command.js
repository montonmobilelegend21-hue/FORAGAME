import { ChannelType, InteractionContextType, MessageFlags, PermissionFlagsBits, SlashCommandBuilder } from "discord.js";
import { clearCommandRule, classifyGuildChannel, listCommandRules, manageableCommands, setChannelPermission, setCommandPermission } from "./store.js";
function displayCommand(name) {
    return manageableCommands.find((command) => command.name === name)?.label ?? `/${name}`;
}
export const commandPermissionsCommand = {
    data: new SlashCommandBuilder()
        .setName("command-permission")
        .setDescription("Atur akses slash command bot per server")
        .setContexts(InteractionContextType.Guild)
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
        .addSubcommand((subcommand) => subcommand
        .setName("channel")
        .setDescription("Atur command yang boleh dipakai di tipe atau channel tertentu")
        .addStringOption((option) => option
        .setName("command")
        .setDescription("Command yang izinnya diatur")
        .addChoices(...manageableCommands.map((command) => ({ name: command.label, value: command.name })))
        .setRequired(true))
        .addStringOption((option) => option
        .setName("channel-type")
        .setDescription("Jenis channel yang diatur")
        .addChoices({ name: "Text channels", value: "text" }, { name: "Voice channels", value: "voice" }, { name: "All channel types", value: "all" })
        .setRequired(true))
        .addStringOption((option) => option
        .setName("scope")
        .setDescription("Berlaku untuk semua atau satu channel tertentu")
        .addChoices({ name: "All channels of this type", value: "all" }, { name: "Specific channel", value: "specific" })
        .setRequired(true))
        .addStringOption((option) => option
        .setName("permission")
        .setDescription("Enable atau disable akses")
        .addChoices({ name: "Enable", value: "enable" }, { name: "Disable", value: "disable" })
        .setRequired(true))
        .addChannelOption((option) => option
        .setName("channel")
        .setDescription("Channel tertentu; wajib untuk scope Specific channel")
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildForum, ChannelType.GuildMedia, ChannelType.GuildVoice, ChannelType.GuildStageVoice)))
        .addSubcommand((subcommand) => subcommand
        .setName("set")
        .setDescription("Enable atau disable command untuk semua orang atau role")
        .addStringOption((option) => option
        .setName("command")
        .setDescription("Command yang izinnya diatur")
        .addChoices(...manageableCommands.map((command) => ({ name: command.label, value: command.name })))
        .setRequired(true))
        .addStringOption((option) => option
        .setName("target")
        .setDescription("Atur akses semua orang atau satu role")
        .addChoices({ name: "Everyone", value: "everyone" }, { name: "Role", value: "role" })
        .setRequired(true))
        .addStringOption((option) => option
        .setName("permission")
        .setDescription("Enable atau disable akses")
        .addChoices({ name: "Enable", value: "enable" }, { name: "Disable", value: "disable" })
        .setRequired(true))
        .addRoleOption((option) => option.setName("role").setDescription("Role yang diatur; wajib jika target Role")))
        .addSubcommand((subcommand) => subcommand
        .setName("list")
        .setDescription("Lihat pengaturan permission command server"))
        .addSubcommand((subcommand) => subcommand
        .setName("clear")
        .setDescription("Hapus pengaturan dan buka command untuk semua")
        .addStringOption((option) => option
        .setName("command")
        .setDescription("Command yang pengaturannya dihapus")
        .addChoices(...manageableCommands.map((command) => ({ name: command.label, value: command.name })))
        .setRequired(true))),
    execute: async (interaction) => {
        if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
            await interaction.reply({ content: "Perlu izin Manage Server untuk mengatur permission command.", flags: MessageFlags.Ephemeral });
            return;
        }
        const guildId = interaction.guildId;
        if (!guildId) {
            await interaction.reply({ content: "Command ini hanya tersedia di server.", flags: MessageFlags.Ephemeral });
            return;
        }
        const action = interaction.options.getSubcommand();
        if (action === "list") {
            const rules = await listCommandRules(guildId);
            const entries = Object.entries(rules);
            const content = entries.length === 0
                ? "Belum ada pengaturan permission. Semua command terbuka untuk anggota."
                : entries.map(([name, rule]) => {
                    const everyone = rule.everyone === undefined ? "disable (default)" : rule.everyone ? "enable" : "disable";
                    const roles = Object.entries(rule.roles).map(([id, enabled]) => `\n- <@&${id}>: ${enabled ? "enable" : "disable"}`).join("");
                    const channelDefaults = rule.channels
                        ? `\nChannels: text ${rule.channels.defaults.text === undefined ? "disabled" : rule.channels.defaults.text ? "enabled" : "disabled"}, voice ${rule.channels.defaults.voice === undefined ? "disabled" : rule.channels.defaults.voice ? "enabled" : "disabled"}`
                        : "";
                    const channelOverrides = Object.entries(rule.channels?.overrides ?? {}).map(([id, enabled]) => `\n- <#${id}>: ${enabled ? "enable" : "disable"}`).join("");
                    return `**${displayCommand(name)}** — Everyone: **${everyone}**${roles}${channelDefaults}${channelOverrides}`;
                }).join("\n\n");
            await interaction.reply({ content: content.slice(0, 1900), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
            return;
        }
        const commandName = interaction.options.getString("command", true);
        if (action === "clear") {
            const existed = await clearCommandRule(guildId, commandName);
            await interaction.reply({
                content: existed ? `Pengaturan ${displayCommand(commandName)} dihapus. Command kembali terbuka untuk semua anggota.` : `${displayCommand(commandName)} sudah terbuka untuk semua anggota.`,
                flags: MessageFlags.Ephemeral,
            });
            return;
        }
        if (action === "channel") {
            const kind = interaction.options.getString("channel-type", true);
            const scope = interaction.options.getString("scope", true);
            const channel = interaction.options.getChannel("channel");
            if (scope === "specific" && !channel) {
                await interaction.reply({ content: "Pilih channel untuk scope Specific channel.", flags: MessageFlags.Ephemeral });
                return;
            }
            if (channel) {
                const actualKind = classifyGuildChannel(channel.type);
                if (!actualKind || (kind !== "all" && actualKind !== kind)) {
                    await interaction.reply({ content: "Jenis channel yang dipilih tidak sesuai dengan channel-type.", flags: MessageFlags.Ephemeral });
                    return;
                }
            }
            const enabled = interaction.options.getString("permission", true) === "enable";
            await setChannelPermission(guildId, commandName, kind, scope, enabled, channel?.id);
            const scopeLabel = scope === "all" ? `semua channel ${kind === "all" ? "text dan voice" : kind}` : `<#${channel.id}>`;
            await interaction.reply({ content: `${displayCommand(commandName)}: permission ${enabled ? "diaktifkan" : "dinonaktifkan"} untuk ${scopeLabel}.`, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
            return;
        }
        const target = interaction.options.getString("target", true);
        const role = interaction.options.getRole("role");
        if (target === "role" && !role) {
            await interaction.reply({ content: "Pilih role jika target yang dipilih adalah Role.", flags: MessageFlags.Ephemeral });
            return;
        }
        const enabled = interaction.options.getString("permission", true) === "enable";
        await setCommandPermission(guildId, commandName, target, enabled, role?.id);
        const targetLabel = target === "everyone" ? "Everyone" : `<@&${role.id}>`;
        const outcome = target === "everyone" && !enabled
            ? "Command dibatasi untuk role yang di-enable. Admin server tetap dapat menggunakannya."
            : `Permission ${enabled ? "diaktifkan" : "dinonaktifkan"} untuk ${targetLabel}.`;
        await interaction.reply({ content: `${displayCommand(commandName)}: ${outcome}`, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    },
};
