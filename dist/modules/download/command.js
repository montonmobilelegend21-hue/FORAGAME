import { randomUUID } from "node:crypto";
import { mkdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AttachmentBuilder, EmbedBuilder, InteractionContextType, MessageFlags, SlashCommandBuilder } from "discord.js";
import { isYouTubePlaylistUrl, maxDownloadDurationSeconds, YtDlpYouTubeProvider } from "../music/audio-provider.js";
const provider = new YtDlpYouTubeProvider();
const maxUploadBytes = Number(process.env.DISCORD_UPLOAD_LIMIT_MB || 25) * 1024 * 1024;
const downloadGuide = [
    "**🎵 Cara Download Musik dari YouTube**",
    "Gunakan `/download`, lalu tempel tautan **satu video YouTube** untuk mengunduh audionya sebagai MP3.",
    "• Tautan playlist tidak didukung.",
    "• Durasi video maksimal 30 menit.",
    "• Tunggu panel menunjukkan **Unduhan selesai** hingga file MP3 muncul.",
    "• Di ponsel, ketuk file MP3 yang terlampir untuk membuka atau menyimpannya.",
].join("\n");
function progressBar(percent) {
    const filled = Math.max(0, Math.min(20, Math.round(percent / 5)));
    return `${"#".repeat(filled)}${"-".repeat(20 - filled)} ${percent.toFixed(1)}%`;
}
function statusPanel(title, state, detail) {
    const panel = new EmbedBuilder()
        .setColor(state === "success" ? 0x57f287 : state === "failed" ? 0xed4245 : 0x5865f2)
        .setTitle(state === "success" ? "Unduhan selesai" : state === "failed" ? "Unduhan gagal" : "Mengunduh audio YouTube")
        .setDescription(`**${title}**\n\n${detail ?? "Menyiapkan unduhan dan menghubungi YouTube..."}`);
    return panel;
}
export const downloadCommand = {
    data: new SlashCommandBuilder()
        .setName("download")
        .setDescription("Unduh audio MP3 dari video YouTube")
        .setContexts(InteractionContextType.Guild)
        .addStringOption((option) => option.setName("url").setDescription("Tautan video YouTube").setMaxLength(2048).setRequired(true)),
    execute: async (interaction) => {
        const url = interaction.options.getString("url", true).trim();
        if (!/^https:\/\/(?:www\.)?(?:youtube\.com|youtu\.be)\//i.test(url)) {
            await interaction.reply({ content: "Masukkan tautan video YouTube HTTPS yang valid.", flags: MessageFlags.Ephemeral });
            return;
        }
        await interaction.reply({ embeds: [statusPanel("Memeriksa tautan...", "processing"), new EmbedBuilder().setColor(0x5865f2).setDescription(downloadGuide)] });
        if (isYouTubePlaylistUrl(url)) {
            await interaction.editReply({ embeds: [statusPanel("Tautan playlist tidak didukung", "failed", "Kirim tautan ke satu video YouTube saja. Hapus parameter `list` dari tautan playlist, atau salin tautan video langsung."), new EmbedBuilder().setColor(0x5865f2).setDescription(downloadGuide)] });
            return;
        }
        const tempDir = join(tmpdir(), "forabot-downloads");
        const filePath = join(tempDir, `${randomUUID()}.mp3`);
        let finalResponseSent = false;
        let downloadedTitle = "Audio YouTube";
        try {
            await mkdir(tempDir, { recursive: true });
            const metadata = await provider.inspectVideo(url);
            downloadedTitle = metadata.title;
            if (metadata.durationSeconds !== null && metadata.durationSeconds > maxDownloadDurationSeconds) {
                const minutes = Math.floor(metadata.durationSeconds / 60);
                const seconds = metadata.durationSeconds % 60;
                await interaction.editReply({ embeds: [statusPanel(metadata.title, "failed", `Durasi video ${minutes} menit ${seconds} detik. Batas download adalah 30 menit. Kirim tautan video yang durasinya 30 menit atau kurang.`), new EmbedBuilder().setColor(0x5865f2).setDescription(downloadGuide)] });
                return;
            }
            let acceptingProgress = true;
            let pendingProgressEdit = Promise.resolve();
            const { title, webpageUrl } = await provider.downloadToFile(url, filePath, undefined, (percent) => {
                if (!acceptingProgress)
                    return;
                const detail = percent === null
                    ? "Audio sedang diproses..."
                    : `Mengunduh audio ${percent.toFixed(1)}%`;
                pendingProgressEdit = pendingProgressEdit
                    .then(async () => {
                    if (!acceptingProgress)
                        return;
                    await interaction.editReply({ embeds: [statusPanel("Audio YouTube", "processing", detail), new EmbedBuilder().setColor(0x5865f2).setDescription(downloadGuide)] });
                })
                    .catch((error) => {
                    if (acceptingProgress)
                        console.warn("Could not update YouTube download progress panel.", error);
                });
            });
            acceptingProgress = false;
            await pendingProgressEdit;
            const fileStat = await stat(filePath);
            if (fileStat.size > maxUploadBytes) {
                await interaction.editReply({ embeds: [statusPanel(title, "failed", `File ${(fileStat.size / 1024 / 1024).toFixed(1)} MB melewati batas unggah ${Math.floor(maxUploadBytes / 1024 / 1024)} MB.`), new EmbedBuilder().setColor(0x5865f2).setDescription(downloadGuide)] });
                return;
            }
            try {
                await interaction.editReply({
                    embeds: [statusPanel(title, "success", `Unduhan berhasil. File MP3 terlampir. Di ponsel, ketuk file untuk membukanya atau tekan lama untuk menyimpannya.\nSumber: ${webpageUrl}`), new EmbedBuilder().setColor(0x5865f2).setDescription(downloadGuide)],
                    files: [new AttachmentBuilder(filePath, { name: `${title.slice(0, 100).replace(/[\\/:*?"<>|]/g, "_") || "audio"}.mp3` })],
                });
                finalResponseSent = true;
            }
            catch (error) {
                const details = error instanceof Error ? error.message : "Kesalahan tidak diketahui.";
                console.error("Could not upload completed YouTube download to Discord.", error);
                await interaction.editReply({ embeds: [statusPanel(title, "failed", `File gagal dikirim ke Discord. Silakan coba lagi.\n${details.slice(0, 500)}`), new EmbedBuilder().setColor(0x5865f2).setDescription(downloadGuide)], files: [] }).catch(() => undefined);
                return;
            }
        }
        catch (error) {
            if (finalResponseSent) {
                console.warn("A post-send download cleanup operation failed; the successful response was preserved.", error);
                return;
            }
            const details = error instanceof Error ? error.message : "Kesalahan tidak diketahui.";
            console.error("YouTube download failed.", error);
            await interaction.editReply({ embeds: [statusPanel("Audio YouTube", "failed", details.slice(0, 1200)), new EmbedBuilder().setColor(0x5865f2).setDescription(downloadGuide)] }).catch(() => undefined);
        }
        finally {
            await rm(filePath, { force: true }).catch((error) => {
                console.error("Could not remove temporary download.", error);
                if (finalResponseSent)
                    return;
            });
        }
    },
};
