import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  type ButtonInteraction,
  type Message,
  type MessageCreateOptions,
  type SendableChannels,
} from "discord.js";
import type { GuildMusicPlayer } from "./voice-player.js";

const panelId = "music-panel:";
const refreshIntervalMs = 10_000;

interface ActivePanel {
  guildId: string;
  message: Message;
  player: GuildMusicPlayer;
  timer: NodeJS.Timeout;
  loadingQuery: string | null;
  loadingError: string | null;
}

function formatTime(seconds: number): string {
  const safeSeconds = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(safeSeconds / 3600);
  const minutes = Math.floor((safeSeconds % 3600) / 60);
  const remainder = safeSeconds % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`
    : `${minutes}:${String(remainder).padStart(2, "0")}`;
}

function createProgressBar(position: number, duration: number | null): string {
  const width = 20;
  const ratio = duration && duration > 0 ? Math.min(1, position / duration) : 0;
  const filled = Math.floor(ratio * width);
  return `${"▰".repeat(filled)}${"▱".repeat(width - filled)}`;
}

function createEmbed(player: GuildMusicPlayer, panel?: Pick<ActivePanel, "loadingQuery" | "loadingError">): EmbedBuilder {
  const track = player.nowPlaying;
  if (panel?.loadingQuery) {
    return new EmbedBuilder()
      .setColor(0xf0b232)
      .setAuthor({ name: "FORAGAME · MUSIC PLAYER" })
      .setTitle("Mencari lagu…")
      .setDescription(`🔎 **${panel.loadingQuery.slice(0, 240)}**\n\nMenyiapkan koneksi voice dan audio YouTube.`);
  }
  if (!track) {
    if (panel?.loadingError) {
      return new EmbedBuilder()
        .setColor(0xed4245)
        .setAuthor({ name: "FORAGAME · MUSIC PLAYER" })
        .setTitle("Lagu tidak dapat diputar")
        .setDescription(panel.loadingError.slice(0, 1000));
    }
    return new EmbedBuilder()
      .setColor(0x5865f2)
      .setAuthor({ name: "FORAGAME · MUSIC PLAYER" })
      .setTitle("Tidak ada lagu diputar")
      .setDescription("Gunakan `?play <judul atau link YouTube>` untuk mulai mendengarkan.");
  }

  const position = player.playbackPositionSeconds;
  const duration = track.durationSeconds;
  const status = player.isPaused ? "⏸️ Dijeda" : "🔊 Sedang diputar";
  const durationLabel = duration === null ? `${formatTime(position)} · LIVE` : `${formatTime(position)} / ${formatTime(duration)}`;
  const playlist = player.activePlaylistName;

  const embed = new EmbedBuilder()
    .setColor(player.isPaused ? 0xf0b232 : 0x5865f2)
    .setAuthor({ name: "FORAGAME · MUSIC PLAYER" })
    .setTitle(track.title.slice(0, 256))
    .setDescription(`${status}\n\n\`${createProgressBar(position, duration)}\`\n\`${durationLabel}\``)
    .addFields(
      { name: "Sumber", value: playlist ? `Playlist · **${playlist}**` : track.source ?? "YouTube", inline: true },
      ...(player.queuedTrackCount > 0 ? [{ name: "Antrean", value: `${player.queuedTrackCount} lagu menunggu`, inline: true }] : []),
    )
    .setFooter({ text: "Progress diperbarui otomatis · gunakan tombol untuk mengontrol musik" });
  if (/^https?:\/\//i.test(track.url)) embed.setURL(track.url);
  return embed;
}

function createControls(player: GuildMusicPlayer) {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${panelId}previous`)
      .setEmoji("⏮️")
      .setLabel("Previous")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!player.canNavigatePlaylist || !player.nowPlaying),
    new ButtonBuilder()
      .setCustomId(`${panelId}${player.isPaused ? "resume" : "pause"}`)
      .setEmoji(player.isPaused ? "▶️" : "⏸️")
      .setLabel(player.isPaused ? "Play" : "Pause")
      .setStyle(ButtonStyle.Primary)
      .setDisabled(!player.nowPlaying),
    new ButtonBuilder()
      .setCustomId(`${panelId}next`)
      .setEmoji("⏭️")
      .setLabel("Next")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!player.canNavigatePlaylist || !player.nowPlaying),
    new ButtonBuilder()
      .setCustomId(`${panelId}stop`)
      .setEmoji("⏹️")
      .setLabel("Stop")
      .setStyle(ButtonStyle.Danger)
      .setDisabled(!player.nowPlaying),
  );
}

export class NowPlayingPanelManager {
  private readonly panelsByGuild = new Map<string, ActivePanel>();

  async show(origin: Message, player: GuildMusicPlayer): Promise<void> {
    if (!origin.guildId) return;
    await this.post(origin.guildId, (payload) => origin.reply(payload), player, null);
  }

  async showLoading(origin: Message, player: GuildMusicPlayer, query: string): Promise<void> {
    if (!origin.guildId) return;
    await this.post(origin.guildId, (payload) => origin.reply(payload), player, query.slice(0, 240));
  }

  async showInChannel(channel: SendableChannels & { guildId: string }, player: GuildMusicPlayer): Promise<void> {
    await this.post(channel.guildId, (payload) => channel.send(payload), player, null);
  }

  async showLoadingInChannel(channel: SendableChannels & { guildId: string }, player: GuildMusicPlayer, query: string): Promise<void> {
    await this.post(channel.guildId, (payload) => channel.send(payload), player, query.slice(0, 240));
  }

  async showError(guildId: string, error: string): Promise<void> {
    const panel = this.panelsByGuild.get(guildId);
    if (!panel) return;
    panel.loadingQuery = null;
    panel.loadingError = error.slice(0, 1000);
    await this.refresh(guildId);
  }

  private async post(
    guildId: string,
    send: (payload: MessageCreateOptions) => Promise<Message>,
    player: GuildMusicPlayer,
    loadingQuery: string | null,
  ): Promise<void> {
    this.removePanel(guildId);
    const panelMessage = await send({
      embeds: [createEmbed(player, { loadingQuery, loadingError: null })],
      components: [createControls(player)],
    });
    const timer = setInterval(() => {
      void this.refresh(guildId).catch((error: unknown) => {
        const label = error instanceof Error ? error.name : "UnknownError";
        console.warn(`[Music] Now-playing panel refresh failed (${label}).`);
      });
    }, refreshIntervalMs);
    timer.unref();
    this.panelsByGuild.set(guildId, { guildId, message: panelMessage, player, timer, loadingQuery, loadingError: null });
  }

  async handleInteraction(interaction: ButtonInteraction): Promise<boolean> {
    if (!interaction.customId.startsWith(panelId)) return false;
    const panel = interaction.guildId ? this.panelsByGuild.get(interaction.guildId) : undefined;
    if (!panel || panel.message.id !== interaction.message.id) {
      await interaction.reply({ content: "Panel ini sudah tidak aktif. Gunakan `?nowplaying` untuk panel terbaru.", flags: MessageFlags.Ephemeral });
      return true;
    }

    await interaction.deferUpdate();
    switch (interaction.customId.slice(panelId.length)) {
      case "previous":
        if (!panel.player.previous()) await this.followUp(interaction, "Previous tersedia saat playlist sedang diputar.");
        break;
      case "next":
        if (!panel.player.skip()) await this.followUp(interaction, "Tidak ada lagu yang sedang diputar.");
        break;
      case "pause":
        if (!panel.player.pause()) await this.followUp(interaction, "Playback tidak dapat dijeda.");
        break;
      case "resume":
        if (!panel.player.resume()) await this.followUp(interaction, "Playback tidak sedang dijeda.");
        break;
      case "stop":
        await panel.player.stop();
        break;
      default:
        return true;
    }
    await this.refresh(panel.guildId);
    return true;
  }

  async refresh(guildId: string): Promise<void> {
    const panel = this.panelsByGuild.get(guildId);
    if (!panel) return;
    if (panel.player.nowPlaying) {
      panel.loadingQuery = null;
      panel.loadingError = null;
    }
    await panel.message.edit({
      embeds: [createEmbed(panel.player, panel)],
      components: [createControls(panel.player)],
    });
  }

  stopAll(): void {
    for (const panel of this.panelsByGuild.values()) clearInterval(panel.timer);
    this.panelsByGuild.clear();
  }

  private removePanel(guildId: string): void {
    const previous = this.panelsByGuild.get(guildId);
    if (previous) clearInterval(previous.timer);
    this.panelsByGuild.delete(guildId);
  }

  private async followUp(interaction: ButtonInteraction, content: string): Promise<void> {
    await interaction.followUp({ content, flags: MessageFlags.Ephemeral });
  }
}

export const musicPanels = new NowPlayingPanelManager();
