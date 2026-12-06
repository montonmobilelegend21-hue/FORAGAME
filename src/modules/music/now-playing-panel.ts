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
  playlistMessage: Message | null;
  send: (payload: MessageCreateOptions) => Promise<Message>;
  player: GuildMusicPlayer;
  timer: NodeJS.Timeout;
  loadingQuery: string | null;
  loadingError: string | null;
  plainText: boolean;
  refreshQueue: Promise<void>;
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
  return `${"\u25B0".repeat(filled)}${"\u25B1".repeat(width - filled)}`;
}

function createEmbed(player: GuildMusicPlayer, panel?: Pick<ActivePanel, "loadingQuery" | "loadingError">): EmbedBuilder {
  const track = player.nowPlaying;
  if (panel?.loadingQuery) {
    return new EmbedBuilder()
      .setColor(0xf0b232)
      .setAuthor({ name: "FORAGAME \u00B7 MUSIC PLAYER" })
      .setTitle("Mencari musik...")
      .setDescription(`\u{1F50E} **${panel.loadingQuery.slice(0, 240)}**\n\nMencari di koleksi musik dan menyiapkan audio untuk diputar.`);
  }
  if (!track) {
    if (panel?.loadingError) {
      return new EmbedBuilder()
        .setColor(0xed4245)
        .setAuthor({ name: "FORAGAME \u00B7 MUSIC PLAYER" })
        .setTitle("Lagu tidak dapat diputar")
        .setDescription(panel.loadingError.slice(0, 1000));
    }
    return new EmbedBuilder()
      .setColor(0x5865f2)
      .setAuthor({ name: "FORAGAME \u00B7 MUSIC PLAYER" })
      .setTitle("Tidak ada lagu diputar")
      .setDescription("Gunakan `?play <judul atau link YouTube>` untuk mulai mendengarkan.");
  }

  const position = player.playbackPositionSeconds;
  const duration = track.durationSeconds;
  const status = player.isPaused ? "\u23F8\uFE0F Dijeda" : "\u{1F50A} Sedang diputar";
  const durationLabel = duration === null ? `${formatTime(position)} \u00B7 LIVE` : `${formatTime(position)} / ${formatTime(duration)}`;
  const playlist = player.activePlaylistName;

  const embed = new EmbedBuilder()
    .setColor(player.isPaused ? 0xf0b232 : 0x5865f2)
    .setAuthor({ name: "FORAGAME \u00B7 MUSIC PLAYER" })
    .setTitle(track.title.slice(0, 256))
    .setDescription(`${status}\n\n\`${createProgressBar(position, duration)}\`\n\`${durationLabel}\``)
    .addFields(
      { name: "Sumber", value: playlist ? `Playlist \u00B7 **${playlist}**` : track.source ?? "YouTube", inline: true },
      ...(track.spotifyUrl ? [{ name: "Spotify", value: `[Open in Spotify](${track.spotifyUrl})`, inline: true }] : []),
      ...(player.queuedTrackCount > 0 ? [{ name: "Antrean", value: `${player.queuedTrackCount} lagu menunggu`, inline: true }] : []),
    )
    .setFooter({ text: "Progress diperbarui otomatis \u00B7 gunakan tombol untuk mengontrol musik" });
  if (/^https?:\/\//i.test(track.url)) embed.setURL(track.url);
  return embed;
}

function createPlainPanel(player: GuildMusicPlayer, loadingQuery: string | null, loadingError: string | null): string {
  if (loadingQuery) return `**FORAGAME · MUSIC PLAYER**\n🔎 Mencari musik: **${loadingQuery.slice(0, 240)}**\nMenyiapkan audio untuk diputar.`;
  const track = player.nowPlaying;
  if (!track) return loadingError
    ? `**FORAGAME · MUSIC PLAYER**\n❌ Lagu tidak dapat diputar\n${loadingError.slice(0, 1000)}`
    : "**FORAGAME · MUSIC PLAYER**\nTidak ada lagu diputar.";
  const status = player.isPaused ? "⏸️ Dijeda" : "🔊 Sedang diputar";
  const time = track.durationSeconds === null
    ? `${formatTime(player.playbackPositionSeconds)} · LIVE`
    : `${formatTime(player.playbackPositionSeconds)} / ${formatTime(track.durationSeconds)}`;
  return `**FORAGAME · MUSIC PLAYER**\n**${track.title.slice(0, 256)}**\n${status} · ${time}\nSumber: ${player.activePlaylistName ? `Playlist · ${player.activePlaylistName}` : track.source ?? "YouTube"}`;
}

function createControls(player: GuildMusicPlayer) {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${panelId}previous`)
      .setEmoji("\u23EE\uFE0F")
      .setLabel("Previous")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!player.canNavigatePlaylist || !player.nowPlaying),
    new ButtonBuilder()
      .setCustomId(`${panelId}${player.isPaused ? "resume" : "pause"}`)
      .setEmoji(player.isPaused ? "\u25B6\uFE0F" : "\u23F8\uFE0F")
      .setLabel(player.isPaused ? "Play" : "Pause")
      .setStyle(ButtonStyle.Primary)
      .setDisabled(!player.nowPlaying),
    new ButtonBuilder()
      .setCustomId(`${panelId}next`)
      .setEmoji("\u23ED\uFE0F")
      .setLabel("Next")
      .setStyle(ButtonStyle.Secondary)
      // skip() also works for a normal single-track playback or queued track;
      // playlist navigation is not required for the Next control.
      .setDisabled(!player.nowPlaying),
    new ButtonBuilder()
      .setCustomId(`${panelId}stop`)
      .setEmoji("\u23F9\uFE0F")
      .setLabel("Stop")
      .setStyle(ButtonStyle.Danger)
      .setDisabled(!player.nowPlaying),
  );
}

function createPlaylistEmbed(player: GuildMusicPlayer): EmbedBuilder {
  const info = player.playlistNavigationInfo;
  const embed = new EmbedBuilder()
    .setColor(0x57f287)
    .setAuthor({ name: "FORAGAME \u00B7 PLAYLIST CONTROL" });
  if (!info) {
    return embed
      .setTitle("Tidak ada playlist aktif")
      .setDescription("Panel ini akan menampilkan navigasi saat playlist sedang diputar.");
  }
  return embed
    .setTitle(info.name.slice(0, 256))
    .setDescription(`Playlist **${info.playlistIndex + 1} / ${info.playlistCount}**\nLagu **${info.trackIndex + 1} / ${info.trackCount}** sedang diputar.`)
    .setFooter({ text: "Gunakan tombol untuk pindah playlist; pemutaran dimulai dari lagu pertama." });
}

function createPlaylistControls(player: GuildMusicPlayer) {
  const info = player.playlistNavigationInfo;
  const disabled = !info || info.playlistCount < 2;
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${panelId}playlist-previous`)
      .setEmoji("\u23EE\uFE0F")
      .setLabel("Playlist sebelumnya")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(disabled),
    new ButtonBuilder()
      .setCustomId(`${panelId}playlist-next`)
      .setEmoji("\u23ED\uFE0F")
      .setLabel("Playlist berikutnya")
      .setStyle(ButtonStyle.Primary)
      .setDisabled(disabled),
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
    const components = [createControls(player)];
    let panelMessage: Message;
    let plainText = false;
    try {
      panelMessage = await send({
        embeds: [createEmbed(player, { loadingQuery, loadingError: null })],
        components,
      });
    } catch (error) {
      const details = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      console.warn(`[Music] Rich player panel send failed; retrying as a text panel (${details}).`);
      panelMessage = await send({
        content: createPlainPanel(player, loadingQuery, null),
        components,
      });
      plainText = true;
    }
    const timer = setInterval(() => {
      void this.refresh(guildId).catch((error: unknown) => {
        const label = error instanceof Error ? error.name : "UnknownError";
        console.warn(`[Music] Now-playing panel refresh failed (${label}).`);
      });
    }, refreshIntervalMs);
    timer.unref();
    this.removePanel(guildId);
    this.panelsByGuild.set(guildId, {
      guildId,
      message: panelMessage,
      playlistMessage: null,
      send,
      player,
      timer,
      loadingQuery,
      loadingError: null,
      plainText,
      refreshQueue: Promise.resolve(),
    });
  }

  async handleInteraction(interaction: ButtonInteraction): Promise<boolean> {
    if (!interaction.customId.startsWith(panelId)) return false;
    const panel = interaction.guildId ? this.panelsByGuild.get(interaction.guildId) : undefined;
    if (!panel || (panel.message.id !== interaction.message.id && panel.playlistMessage?.id !== interaction.message.id)) {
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
      case "playlist-previous":
        if (!panel.player.previousPlaylist()) await this.followUp(interaction, "Tidak ada playlist lain sebelumnya.");
        break;
      case "playlist-next":
        if (!panel.player.nextPlaylist()) await this.followUp(interaction, "Tidak ada playlist lain berikutnya.");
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
    const refreshTask = panel.refreshQueue.then(() => this.refreshPanel(panel));
    panel.refreshQueue = refreshTask.catch((error: unknown) => {
      const label = error instanceof Error ? error.message : "UnknownError";
      console.warn(`[Music] Panel refresh failed (${label}).`);
    });
    await panel.refreshQueue;
  }

  private async refreshPanel(panel: ActivePanel): Promise<void> {
    if (this.panelsByGuild.get(panel.guildId) !== panel) return;
    if (panel.player.nowPlaying) {
      panel.loadingQuery = null;
      panel.loadingError = null;
    }
    const updates: Promise<unknown>[] = [panel.message.edit(panel.plainText
      ? { content: createPlainPanel(panel.player, panel.loadingQuery, panel.loadingError), embeds: [], components: [createControls(panel.player)] }
      : { embeds: [createEmbed(panel.player, panel)], components: [createControls(panel.player)] })];
    if (panel.player.playlistNavigationInfo) {
      if (!panel.playlistMessage) {
        const playlistMessage = await panel.send({
          embeds: [createPlaylistEmbed(panel.player)],
          components: [createPlaylistControls(panel.player)],
        });
        if (this.panelsByGuild.get(panel.guildId) === panel) panel.playlistMessage = playlistMessage;
      } else {
        updates.push(panel.playlistMessage.edit({
          embeds: [createPlaylistEmbed(panel.player)],
          components: [createPlaylistControls(panel.player)],
        }));
      }
    } else if (panel.playlistMessage) {
      const oldPlaylistMessage = panel.playlistMessage;
      panel.playlistMessage = null;
      updates.push(oldPlaylistMessage.delete().catch(() => undefined));
    }
    const results = await Promise.allSettled(updates);
    for (const result of results) {
      if (result.status === "rejected") {
        const label = result.reason instanceof Error ? result.reason.message : "UnknownError";
        console.warn(`[Music] One player panel could not be updated (${label}).`);
      }
    }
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
