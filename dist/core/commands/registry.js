import { newsSourceCommand } from "../../modules/news/source/command.js";
import { newsTestCommand } from "../../modules/news/test/command.js";
import { musicPlaylistCommand } from "../../modules/music/playlist-command.js";
export const commands = [newsSourceCommand, newsTestCommand, musicPlaylistCommand];
export const commandByName = new Map(commands.map((command) => [command.data.name, command]));
