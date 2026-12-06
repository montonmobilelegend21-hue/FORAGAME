import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ChannelType, PermissionFlagsBits } from "discord.js";
export const manageableCommands = [
    { name: "announce", label: "/announce" },
    { name: "download", label: "/download" },
    { name: "external-add-music", label: "/external-add-music" },
    { name: "news-source", label: "/news-source" },
    { name: "news-test", label: "/news-test" },
    { name: "playlist", label: "/playlist" },
    { name: "?play", label: "?play / ?p" },
    { name: "?skip", label: "?skip" },
    { name: "?previous", label: "?previous / ?prev" },
    { name: "?pause", label: "?pause" },
    { name: "?resume", label: "?resume" },
    { name: "?stop", label: "?stop" },
    { name: "?leave", label: "?leave" },
    { name: "?nowplaying", label: "?nowplaying / ?np" },
];
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const configPath = join(projectRoot, "data", "command-permissions.json");
let writeQueue = Promise.resolve();
async function readConfig() {
    try {
        const parsed = JSON.parse(await readFile(configPath, "utf8"));
        if (typeof parsed !== "object" || parsed === null)
            return {};
        const config = parsed;
        for (const guildRules of Object.values(config)) {
            for (const [commandName, value] of Object.entries(guildRules)) {
                if (typeof value !== "object" || value === null)
                    continue;
                const oldRule = value;
                if (Array.isArray(oldRule.roles) || Array.isArray(oldRule.users)) {
                    const roles = Object.fromEntries((Array.isArray(oldRule.roles) ? oldRule.roles : []).filter((id) => typeof id === "string").map((id) => [id, true]));
                    const users = Object.fromEntries((Array.isArray(oldRule.users) ? oldRule.users : []).filter((id) => typeof id === "string").map((id) => [id, true]));
                    guildRules[commandName] = { ...oldRule, roles, users };
                }
            }
        }
        return config;
    }
    catch (error) {
        if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT")
            return {};
        throw error;
    }
}
async function writeConfig(config) {
    await mkdir(dirname(configPath), { recursive: true });
    const temporaryPath = `${configPath}.tmp`;
    await writeFile(temporaryPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
    await rename(temporaryPath, configPath);
}
function updateConfig(update) {
    const operation = writeQueue.then(async () => {
        const config = await readConfig();
        update(config);
        await writeConfig(config);
    });
    writeQueue = operation.catch(() => undefined);
    return operation;
}
function getRule(config, guildId, commandName) {
    return config[guildId]?.[commandName];
}
export async function setCommandPermission(guildId, commandName, target, enabled, roleId) {
    await updateConfig((config) => {
        config[guildId] ??= {};
        const guildRules = config[guildId];
        const rawRule = guildRules[commandName];
        const rule = rawRule ?? { everyone: true, roles: {} };
        if (target === "everyone")
            rule.everyone = enabled;
        else if (roleId)
            rule.roles[roleId] = enabled;
        guildRules[commandName] = rule;
    });
}
export async function setChannelPermission(guildId, commandName, kind, scope, enabled, channelId) {
    await updateConfig((config) => {
        config[guildId] ??= {};
        const guildRules = config[guildId];
        const rule = guildRules[commandName] ?? { roles: {} };
        const policy = rule.channels ?? { defaults: {}, overrides: {} };
        if (scope === "all") {
            const kinds = kind === "all" ? ["text", "voice"] : [kind];
            for (const channelKind of kinds)
                policy.defaults[channelKind] = enabled;
        }
        else if (channelId) {
            if (policy.defaults.text === undefined && policy.defaults.voice === undefined && Object.keys(policy.overrides).length === 0) {
                policy.defaults.text = false;
                policy.defaults.voice = false;
            }
            policy.overrides[channelId] = enabled;
        }
        rule.channels = policy;
        guildRules[commandName] = rule;
    });
}
export async function clearCommandRule(guildId, commandName) {
    let existed = false;
    await updateConfig((config) => {
        existed = Boolean(config[guildId]?.[commandName]);
        const guildRules = config[guildId];
        if (guildRules) {
            delete guildRules[commandName];
            if (Object.keys(guildRules).length === 0)
                delete config[guildId];
        }
    });
    return existed;
}
export async function listCommandRules(guildId) {
    const config = await readConfig();
    return config[guildId] ?? {};
}
export async function canRunCommand(interaction, commandName) {
    const member = interaction.member;
    const memberRoles = member?.roles;
    const roleIds = !memberRoles ? [] : Array.isArray(memberRoles)
        ? memberRoles
        : "cache" in memberRoles
            ? memberRoles.cache.map((role) => role.id)
            : [];
    return canRunWithContext(interaction.guildId, commandName, interaction.user.id, roleIds, interaction.channel?.id ?? "", interaction.channel?.type ?? null, interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild) ?? false);
}
export async function canRunMessageCommand(message, commandName) {
    if (!message.guildId || !message.member)
        return false;
    return canRunWithContext(message.guildId, commandName, message.author.id, message.member.roles.cache.map((role) => role.id), message.channel.id, message.channel.type, message.member.permissions.has(PermissionFlagsBits.ManageGuild));
}
async function canRunWithContext(guildId, commandName, userId, roleIds, channelId, channelType, isAdmin) {
    if (isAdmin)
        return true;
    const config = await readConfig();
    const rule = getRule(config, guildId, commandName);
    if (!rule)
        return true;
    if (rule.everyone !== undefined || Object.keys(rule.roles).length > 0 || Object.keys(rule.users ?? {}).length > 0) {
        if (rule.users?.[userId] === false)
            return false;
        const userGranted = rule.users?.[userId] === true;
        if (roleIds.some((roleId) => rule.roles[roleId] === false))
            return false;
        const roleGranted = roleIds.some((roleId) => rule.roles[roleId] === true);
        if (!userGranted && !roleGranted && !(rule.everyone ?? false))
            return false;
    }
    const policy = rule.channels;
    if (!policy)
        return true;
    if (channelType === null)
        return false;
    const kind = classifyGuildChannel(channelType);
    if (!kind)
        return false;
    const channelOverride = policy.overrides[channelId];
    if (channelOverride !== undefined)
        return channelOverride;
    return policy.defaults[kind] ?? false;
}
export function classifyGuildChannel(type) {
    if (type === ChannelType.GuildText || type === ChannelType.GuildAnnouncement || type === ChannelType.GuildForum || type === ChannelType.GuildMedia)
        return "text";
    if (type === ChannelType.GuildVoice || type === ChannelType.GuildStageVoice)
        return "voice";
    return null;
}
