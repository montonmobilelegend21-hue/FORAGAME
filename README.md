# FORAGAME Discord Bot

Fondasi bot Discord FORAGAME dengan arsitektur modular monolith. Fase ini menyiapkan TypeScript, Discord.js, Prisma, dan SQLite; fitur bot akan ditambahkan pada fase berikutnya.

## Persyaratan

- Node.js 24 atau versi LTS yang kompatibel
- npm

## Setup lokal

1. Jalankan `npm install`.
2. Salin `.env.example` menjadi `.env` dan isi konfigurasi Discord bila diperlukan.
3. Jalankan `npm run db:generate` untuk membuat Prisma Client.
4. Jalankan `npm run db:migrate -- --name init` untuk migrasi development.
5. Jalankan `npm run dev` untuk development.

Database SQLite berada di `data/foragame.db`. Jangan masukkan token Discord atau `.env` ke Git.

## Scripts

- `npm run dev` — menjalankan entry point dengan watch mode.
- `npm run build` — compile TypeScript ke `dist/`.
- `npm run typecheck` — pemeriksaan tipe tanpa emit.
- `npm run db:validate` — memvalidasi schema Prisma.
- `npm run db:generate` — menghasilkan Prisma Client.
- `npm run db:migrate -- --name <nama>` — membuat/menjalankan migrasi development.
- `npm run db:deploy` — menerapkan migrasi yang sudah ada.
- `npm run commands:deploy` — mendaftarkan slash commands ke guild Discord.

## News source management

Slash command `/news-source` menyediakan subcommands `add`, `list`, `enable`, dan `disable`. Command hanya tersedia di konteks server Discord. Setelah mengisi `DISCORD_TOKEN`, `DISCORD_CLIENT_ID`, dan `DISCORD_GUILD_ID` di `.env`, build dan daftarkan command dengan:

```sh
npm run build
npm run commands:deploy
```

Pendaftaran memakai Discord application guild commands untuk guild yang ditentukan oleh `DISCORD_GUILD_ID`. Menjalankan deploy script diperlukan sebelum command tersedia di Discord.

RSS fetcher berjalan otomatis setelah bot Discord siap: satu fetch langsung saat startup, lalu berulang setiap 15 menit. Setiap siklus memproses sumber yang enabled dan menyimpan artikel baru ke SQLite; modul ini belum mengirim artikel ke Discord. Hentikan bot dengan `Ctrl+C` atau `SIGTERM` agar scheduler menunggu siklus aktif dan koneksi Prisma ditutup dengan benar.

Setiap siklus RSS dilanjutkan dengan Discord Delivery menggunakan channel per source. Konfigurasikan tujuan dengan `/news-source set-channel`, dan hapus tujuannya dengan `/news-source remove-channel`. Delivery melewatkan record `PENDING` yang masih dalam lease 30 menit; record `PENDING` yang lebih lama ditandai `FAILED` untuk dicoba pada siklus berikutnya. Jika bot berhenti setelah Discord menerima pesan tetapi sebelum status `SENT` tersimpan, hasil pengiriman tidak dapat dipastikan dan retry berikutnya berpotensi membuat duplikat.

## Music

Music controls use message prefix commands: `?play <title, YouTube URL, playlist URL, or saved playlist number>`, `?skip`, `?previous`, `?pause`, `?resume`, `?stop`, `?leave`, and `?nowplaying`. Add and list saved server playlists with `/playlist add` and `/playlist list`. A playlist passed directly to `?play` is loaded for that session; saved playlists are selected by number. Each selected playlist plays in order and loops back to its first track indefinitely. Title searches check the external music library first and fall back to YouTube when there is no local match. Direct YouTube links and YouTube playlists keep their normal behavior.

Put audio files under `data/music-library/` (subfolders are scanned too), or set `MUSIC_LIBRARY_PATH` to a mounted external disk/NAS path. Supported file types: MP3, M4A, AAC, OGG, OPUS, WAV, FLAC, and WEBM. Search matches file names, for example `?play Separuh Aku`. The library is rescanned every 30 seconds. Local tracks are streamed directly from the storage path through FFmpeg; the bot does not download or copy audio into that folder.

Install `yt-dlp` and FFmpeg on the bot host and make them available on `PATH`, or configure `YT_DLP_PATH` and `FFMPEG_PATH` in `.env`. YouTube requests use direct access by default; set `YT_DLP_PROXY` only when the host requires an HTTP proxy. Enable the **Message Content Intent** in the Discord Developer Portal; the bot also needs View Channel, Connect, and Speak permissions. Apply the database migration with `npm run db:deploy` before using `/playlist`.

## Struktur

Kode aplikasi berada di `src/`, dipisah menjadi `core`, `modules`, `database`, `shared`, dan `config`. Schema dan migrasi berada di `prisma/`; dokumentasi tambahan di `docs/`; pengujian disiapkan di `tests/`.
