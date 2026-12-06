import type { BotCommand } from "./types.js";
import { newsSourceCommand } from "../../modules/news/source/command.js";
import { newsTestCommand } from "../../modules/news/test/command.js";
import { musicPlaylistCommand } from "../../modules/music/playlist-command.js";
import { externalAddMusicCommand } from "../../modules/music/external-add-music-command.js";
import { downloadCommand } from "../../modules/download/command.js";
import { announceCommand } from "../../modules/announce/command.js";
import { commandPermissionsCommand } from "../../modules/command-permissions/command.js";

export const commands: BotCommand[] = [newsSourceCommand, newsTestCommand, musicPlaylistCommand, externalAddMusicCommand, downloadCommand, announceCommand, commandPermissionsCommand];
export const commandByName = new Map(commands.map((command) => [command.data.name, command]));
