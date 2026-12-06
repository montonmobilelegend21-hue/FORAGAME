import { randomUUID } from "node:crypto";
import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { EmbedBuilder, InteractionContextType, MessageFlags, SlashCommandBuilder } from "discord.js";
import { isYouTubePlaylistUrl, maxDownloadDurationSeconds, YtDlpYouTubeProvider } from "./audio-provider.js";
import { externalMusicLibrary, getMusicLibraryRoot } from "./external-storage-provider.js";
import { uploadTrackToR2 } from "./r2-library-storage.js";
const provider = new YtDlpYouTubeProvider();
const maxBatchLinks = 50;
const maxTextFileBytes = 1024 * 1024;
const guide = [
    "**Simpan musik ke koleksi external**",
    "Kirim tautan satu video YouTube atau file `.txt` dengan satu tautan per baris. Playlist dan video berdurasi lebih dari 30 menit tidak diterima.",
    "Audio disimpan sebagai MP3, diunggah ke Cloudflare R2, lalu manifest koleksi diperbarui otomatis.",
].join("\n");
function statusPanel(title, state, detail) {
    return new EmbedBuilder()
        .setColor(state === "success" ? 0x57f287 : state === "failed" ? 0xed4245 : state === "duplicate" ? 0xf0b232 : 0x5865f2)
        .setTitle(state === "success" ? "Musik ditambahkan" : state === "failed" ? "Gagal menambahkan musik" : state === "duplicate" ? "Musik mirip sudah ada" : "Menambahkan musik ke external storage")
        .setDescription(`**${title.slice(0, 256)}**\n\n${detail}`);
}
function cleanMusicTitle(input) {
    const lyricTag = "(?:official\\s+)?(?:lyrics?(?:\\s+video)?|lirik(?:\\s+video)?)";
    return input
        .replace(new RegExp(`\\s*\\[\\s*${lyricTag}\\s*\\]`, "gi"), " ")
        .replace(new RegExp(`\\s*\\(\\s*${lyricTag}\\s*\\)`, "gi"), " ")
        .replace(new RegExp(`\\s*[-–—|]\\s*${lyricTag}(?:\\s*\\([^)]*\\))?\\s*$`, "i"), "")
        .replace(new RegExp(`\\s+${lyricTag}\\s*$`, "i"), "")
        .replace(/\s+/g, " ")
        .trim();
}
function safeFilePart(title) {
    let safe = Array.from(title.normalize("NFKC")
        .replace(/[<>:"/\\|?*\u0000-\u001F]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .replace(/[. ]+$/g, ""))
        .slice(0, 100)
        .join("");
    if (!safe || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(safe))
        safe = `music-${safe || "track"}`;
    return safe;
}
function videoIdFromUrl(value) {
    try {
        const url = new URL(value);
        const id = url.searchParams.get("v") || url.pathname.split("/").filter(Boolean).at(-1);
        return id && /^[A-Za-z0-9_-]{6,20}$/.test(id) ? id : randomUUID();
    }
    catch {
        return randomUUID();
    }
}
async function createOutputPath(root, title, videoId) {
    const base = `${safeFilePart(title)} [${videoId}]`;
    for (let index = 1; index <= 1000; index += 1) {
        const suffix = index === 1 ? "" : ` (${index})`;
        const target = path.join(root, `${base}${suffix}.mp3`);
        try {
            await stat(target);
        }
        catch (error) {
            if (error.code === "ENOENT")
                return target;
            throw error;
        }
    }
    throw new Error("Tidak bisa menentukan nama file musik yang tersedia di library.");
}
async function readLinkFile(attachment) {
    if (!attachment.name.toLowerCase().endsWith(".txt"))
        throw new Error("Lampirkan file berformat `.txt`.");
    if (attachment.size > maxTextFileBytes)
        throw new Error("Ukuran file TXT maksimal 1 MiB.");
    const attachmentUrl = new URL(attachment.url);
    if (attachmentUrl.protocol !== "https:" || !["cdn.discordapp.com", "media.discordapp.net"].includes(attachmentUrl.hostname.toLowerCase())) {
        throw new Error("URL file lampiran Discord tidak valid.");
    }
    const response = await fetch(attachmentUrl, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok)
        throw new Error(`File TXT gagal dibaca (HTTP ${response.status}).`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.byteLength > maxTextFileBytes)
        throw new Error("Ukuran file TXT maksimal 1 MiB.");
    const contents = bytes.toString("utf8").replace(/^\uFEFF/, "");
    const links = contents.split(/\r\n|\n|\r/)
        .map((value, index) => ({ line: index + 1, url: value.trim() }))
        .filter((entry) => entry.url.length > 0 && !entry.url.startsWith("#"));
    if (links.length === 0)
        throw new Error("File TXT tidak berisi tautan.");
    if (links.length > maxBatchLinks)
        throw new Error(`Maksimal ${maxBatchLinks} tautan per file TXT.`);
    return links;
}
async function downloadOne(url, root, onProgress) {
    if (!/^https:\/\/(?:www\.)?(?:youtube\.com|youtu\.be)\//i.test(url))
        throw new Error("Baris ini bukan tautan video YouTube HTTPS yang valid.");
    if (isYouTubePlaylistUrl(url))
        throw new Error("Tautan playlist tidak didukung; kirim link satu video.");
    const metadata = await provider.inspectVideo(url);
    const title = cleanMusicTitle(metadata.title) || metadata.title;
    if (metadata.durationSeconds !== null && metadata.durationSeconds > maxDownloadDurationSeconds) {
        const minutes = Math.floor(metadata.durationSeconds / 60);
        const seconds = metadata.durationSeconds % 60;
        throw new Error(`Durasi video ${minutes} menit ${seconds} detik melebihi batas 30 menit.`);
    }
    const duplicate = await externalMusicLibrary.findSimilarLibraryFile(title);
    if (duplicate)
        return { title, outputPath: null, duplicateOf: path.basename(duplicate.filePath) };
    const outputPath = await createOutputPath(root, title, videoIdFromUrl(metadata.webpageUrl));
    try {
        await provider.downloadToFile(url, outputPath, undefined, onProgress);
        const fileInfo = await stat(outputPath);
        if (fileInfo.size === 0)
            throw new Error("File MP3 yang dihasilkan kosong.");
        const duplicateAfterDownload = await externalMusicLibrary.findSimilarLibraryFile(title, outputPath);
        if (duplicateAfterDownload) {
            await rm(outputPath, { force: true });
            return { title, outputPath: null, duplicateOf: path.basename(duplicateAfterDownload.filePath) };
        }
        const mediaUrl = await uploadTrackToR2(outputPath, title);
        return { title, outputPath, mediaUrl };
    }
    catch (error) {
        await rm(outputPath, { force: true }).catch(() => undefined);
        throw error;
    }
}
async function addFromLinkFile(interaction, attachment, root) {
    let links;
    try {
        links = await readLinkFile(attachment);
        await mkdir(root, { recursive: true });
    }
    catch (error) {
        const details = error instanceof Error ? error.message : "File TXT tidak dapat dibaca.";
        await interaction.editReply({ embeds: [statusPanel("File TXT tidak dapat diproses", "failed", details), new EmbedBuilder().setColor(0x5865f2).setDescription(guide)] });
        return;
    }
    const results = [];
    let pendingProgressEdit = Promise.resolve();
    for (let index = 0; index < links.length; index += 1) {
        const link = links[index];
        let acceptingProgress = true;
        let lastProgress = -10;
        await interaction.editReply({
            embeds: [statusPanel(`Link ${index + 1}/${links.length}`, "processing", `Memproses baris **${link.line}** dari file TXT.`), new EmbedBuilder().setColor(0x5865f2).setDescription(guide)],
        }).catch((error) => console.warn("Could not update external batch progress panel.", error));
        try {
            const downloaded = await downloadOne(link.url, root, (percent) => {
                if (!acceptingProgress || (percent !== null && percent < lastProgress + 5 && percent < 100))
                    return;
                if (percent !== null)
                    lastProgress = percent;
                const detail = percent === null ? "Audio sedang diproses..." : `Baris ${link.line} · unduhan ${percent.toFixed(1)}%`;
                pendingProgressEdit = pendingProgressEdit.then(async () => {
                    if (!acceptingProgress)
                        return;
                    await interaction.editReply({
                        embeds: [statusPanel(`Link ${index + 1}/${links.length}`, "processing", detail), new EmbedBuilder().setColor(0x5865f2).setDescription(guide)],
                    });
                }).catch((error) => console.warn("Could not update external batch progress panel.", error));
            });
            acceptingProgress = false;
            await pendingProgressEdit;
            results.push({
                line: link.line,
                url: link.url,
                title: downloaded.title,
                ...(downloaded.outputPath ? { fileName: path.basename(downloaded.outputPath) } : {}),
                ...(downloaded.mediaUrl ? { mediaUrl: downloaded.mediaUrl } : {}),
                ...(downloaded.duplicateOf ? { duplicateOf: downloaded.duplicateOf } : {}),
            });
        }
        catch (error) {
            acceptingProgress = false;
            await pendingProgressEdit;
            const details = error instanceof Error ? error.message : "Kesalahan tidak diketahui.";
            results.push({ line: link.line, url: link.url, error: details.replace(/\s+/g, " ").slice(0, 500) });
            console.warn(`External music batch failed at TXT line ${link.line}.`, error);
        }
    }
    const successes = results.filter((result) => !result.error && !result.duplicateOf);
    const duplicates = results.filter((result) => result.duplicateOf);
    const failures = results.filter((result) => result.error);
    const report = [
        "HASIL /external-add-music",
        `Total tautan: ${results.length}`,
        `Berhasil: ${successes.length}`,
        `Duplikat dilewati: ${duplicates.length}`,
        `Gagal: ${failures.length}`,
        "",
        "BERHASIL:",
        ...(successes.length ? successes.filter((result) => result.fileName).map((result) => `Baris ${result.line} | ${result.title} | ${result.fileName} | ${result.mediaUrl}`) : ["Tidak ada"]),
        "",
        "DUPLIKAT DILEWATI:",
        ...(duplicates.length ? duplicates.map((result) => `Baris ${result.line} | ${result.title} | sudah ada: ${result.duplicateOf}`) : ["Tidak ada"]),
        "",
        "GAGAL:",
        ...(failures.length ? failures.map((result) => `Baris ${result.line} | ${result.url} | ${result.error}`) : ["Tidak ada"]),
        "",
    ].join("\n");
    const reportName = `external-add-report-${Date.now()}-${randomUUID().slice(0, 8)}.txt`;
    const reportPath = path.join(root, reportName);
    let reportSaved = false;
    try {
        await writeFile(reportPath, report, { encoding: "utf8", flag: "wx" });
        reportSaved = true;
    }
    catch (error) {
        console.error("Could not write external music batch report.", error);
    }
    const failedLines = failures.map((result) => result.line).join(", ") || "tidak ada";
    const successfulLines = successes.map((result) => result.line).join(", ") || "tidak ada";
    const duplicateLines = duplicates.map((result) => result.line).join(", ") || "tidak ada";
    const details = [
        `Selesai memproses **${results.length}** link secara berurutan.`,
        `Berhasil: **${successes.length}** (baris: ${successfulLines}).`,
        `Duplikat dilewati: **${duplicates.length}** (baris: ${duplicateLines}).`,
        `Gagal: **${failures.length}** (baris: ${failedLines}).`,
        reportSaved ? `Laporan lengkap: \`${path.relative(process.cwd(), reportPath) || reportPath}\`` : "Laporan TXT gagal disimpan; ringkasan tersedia di panel ini.",
    ].join("\n");
    await interaction.editReply({
        embeds: [statusPanel("Proses daftar selesai", failures.length ? "failed" : duplicates.length ? "duplicate" : "success", details), new EmbedBuilder().setColor(0x5865f2).setDescription(guide)],
    }).catch((error) => console.error("Could not send external batch summary.", error));
}
export const externalAddMusicCommand = {
    data: new SlashCommandBuilder()
        .setName("external-add-music")
        .setDescription("Unduh audio YouTube, unggah ke Cloudflare R2, dan perbarui manifest")
        .setContexts(InteractionContextType.Guild)
        .addStringOption((option) => option
        .setName("url")
        .setDescription("Tautan satu video YouTube")
        .setMaxLength(2048)
        .setRequired(false))
        .addAttachmentOption((option) => option
        .setName("file")
        .setDescription("File TXT berisi satu link YouTube per baris")
        .setRequired(false)),
    execute: async (interaction) => {
        const url = interaction.options.getString("url")?.trim() ?? "";
        const attachment = interaction.options.getAttachment("file");
        if (Boolean(url) === Boolean(attachment)) {
            await interaction.reply({ content: "Isi salah satu opsi: `url` untuk satu video atau `file` untuk daftar link TXT.", flags: MessageFlags.Ephemeral });
            return;
        }
        if (url && !/^https:\/\/(?:www\.)?(?:youtube\.com|youtu\.be)\//i.test(url)) {
            await interaction.reply({ content: "Masukkan tautan video YouTube HTTPS yang valid.", flags: MessageFlags.Ephemeral });
            return;
        }
        await interaction.reply({
            embeds: [statusPanel(attachment ? "Membaca daftar link..." : "Memeriksa tautan...", "processing", attachment ? "Menyiapkan proses berurutan." : "Menyiapkan unduhan."), new EmbedBuilder().setColor(0x5865f2).setDescription(guide)],
        });
        const root = getMusicLibraryRoot();
        if (attachment) {
            await addFromLinkFile(interaction, attachment, root);
            return;
        }
        if (isYouTubePlaylistUrl(url)) {
            await interaction.editReply({
                embeds: [statusPanel("Link playlist tidak didukung", "failed", "Kirim tautan langsung ke satu video YouTube."), new EmbedBuilder().setColor(0x5865f2).setDescription(guide)],
            });
            return;
        }
        let outputPath = null;
        let saved = false;
        let title = "Audio YouTube";
        try {
            await mkdir(root, { recursive: true });
            const metadata = await provider.inspectVideo(url);
            title = cleanMusicTitle(metadata.title) || metadata.title;
            if (metadata.durationSeconds !== null && metadata.durationSeconds > maxDownloadDurationSeconds) {
                const minutes = Math.floor(metadata.durationSeconds / 60);
                const seconds = metadata.durationSeconds % 60;
                await interaction.editReply({
                    embeds: [statusPanel(title, "failed", `Durasi video ${minutes} menit ${seconds} detik. Batas maksimal adalah 30 menit.`), new EmbedBuilder().setColor(0x5865f2).setDescription(guide)],
                });
                return;
            }
            const duplicate = await externalMusicLibrary.findSimilarLibraryFile(title);
            if (duplicate) {
                await interaction.editReply({
                    embeds: [statusPanel(title, "duplicate", `Lagu dengan judul/artis yang mirip sudah ada di library: \`${path.basename(duplicate.filePath)}\`. File baru dilewati.`), new EmbedBuilder().setColor(0x5865f2).setDescription(guide)],
                });
                return;
            }
            outputPath = await createOutputPath(root, title, videoIdFromUrl(metadata.webpageUrl));
            let acceptingProgress = true;
            let pendingProgressEdit = Promise.resolve();
            await provider.downloadToFile(url, outputPath, undefined, (percent) => {
                if (!acceptingProgress)
                    return;
                const detail = percent === null ? "Audio sedang diproses..." : `Mengunduh audio ${percent.toFixed(1)}%`;
                pendingProgressEdit = pendingProgressEdit
                    .then(async () => {
                    if (!acceptingProgress)
                        return;
                    await interaction.editReply({
                        embeds: [statusPanel(title, "processing", detail), new EmbedBuilder().setColor(0x5865f2).setDescription(guide)],
                    });
                })
                    .catch((error) => {
                    if (acceptingProgress)
                        console.warn("Could not update external music download progress panel.", error);
                });
            });
            acceptingProgress = false;
            await pendingProgressEdit;
            const fileInfo = await stat(outputPath);
            if (fileInfo.size === 0)
                throw new Error("yt-dlp selesai tetapi file MP3 yang dihasilkan kosong.");
            const duplicateAfterDownload = await externalMusicLibrary.findSimilarLibraryFile(title, outputPath);
            if (duplicateAfterDownload) {
                await rm(outputPath, { force: true });
                outputPath = null;
                await interaction.editReply({
                    embeds: [statusPanel(title, "duplicate", `Lagu mirip sudah masuk ke library: \`${path.basename(duplicateAfterDownload.filePath)}\`. Hasil unduhan duplikat dihapus dan tidak disimpan.`), new EmbedBuilder().setColor(0x5865f2).setDescription(guide)],
                });
                return;
            }
            const mediaUrl = await uploadTrackToR2(outputPath, title);
            await interaction.editReply({
                embeds: [
                    statusPanel(title, "success", `Audio berhasil diunggah ke Cloudflare R2 dan manifest diperbarui.\nURL: ${mediaUrl}`),
                    new EmbedBuilder().setColor(0x5865f2).setDescription(guide),
                ],
            });
            saved = true;
        }
        catch (error) {
            const details = error instanceof Error ? error.message : "Kesalahan tidak diketahui.";
            console.error("Could not add YouTube audio to external music storage.", error);
            await interaction.editReply({
                embeds: [statusPanel(title, "failed", details.slice(0, 1200)), new EmbedBuilder().setColor(0x5865f2).setDescription(guide)],
            }).catch(() => undefined);
        }
        finally {
            if (outputPath && !saved) {
                await rm(outputPath, { force: true }).catch((error) => {
                    console.error("Could not remove incomplete external music download.", error);
                });
            }
        }
    },
};
