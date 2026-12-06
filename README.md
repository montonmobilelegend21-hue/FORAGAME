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

Music controls use message prefix commands: `?play <title, YouTube URL, playlist URL, or saved playlist number>`, `?skip`, `?previous`, `?pause`, `?resume`, `?stop`, `?leave`, and `?nowplaying`. Add and list saved server playlists with `/playlist add` and `/playlist list`. A playlist passed directly to `?play` is loaded for that session; saved playlists are selected by number. Each selected playlist plays in order and loops back to its first track indefinitely. Title searches check the external music library first, then Spotify catalog metadata, then YouTube. Spotify is used to identify a track; playback audio is resolved from YouTube. Direct YouTube links and YouTube playlists keep their existing behavior. Spotify track links are supported; Spotify playlists are not.

Put audio files under `data/music-library/` (subfolders are scanned too), or set `MUSIC_LIBRARY_PATH` to a mounted external disk/NAS path. You can also set `MUSIC_LIBRARY_INDEX_URL` to an HTTP(S) URL that serves a JSON manifest for remote audio. The manifest can be either an array or an object with a `tracks` array:

```json
{
  "tracks": [
    { "title": "Separuh Aku", "url": "https://storage.example.com/music/separuh-aku.mp3" }
  ]
}
```

The media URLs must be direct HTTP(S) audio URLs reachable from the bot host; ordinary share pages are not supported. Local files and manifest entries are both searched by title. Supported local file types: MP3, M4A, AAC, OGG, OPUS, WAV, FLAC, and WEBM. The library index refreshes every 30 seconds. Audio streams directly from its local path or remote URL through FFmpeg; the bot does not download or copy tracks into local storage.

`/external-add-music` can upload downloaded MP3 files to Cloudflare R2 and append them to the public `index.json` manifest. Configure `R2_ACCOUNT_ID`, `R2_BUCKET_NAME`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, and `R2_PUBLIC_BASE_URL`; the R2 API token should have object read/write access only to the music bucket. `MUSIC_LIBRARY_INDEX_URL` must point to the public manifest, and audio objects are written under `Music/`.

Install `yt-dlp` and FFmpeg on the bot host and make them available on `PATH`, or configure `YT_DLP_PATH` and `FFMPEG_PATH` in `.env`. YouTube requests use direct access by default; set `YT_DLP_PROXY` only when the host requires an HTTP proxy. Enable the **Message Content Intent** in the Discord Developer Portal; the bot also needs View Channel, Connect, and Speak permissions. Apply the database migration with `npm run db:deploy` before using `/playlist`.

To enable Spotify catalog search from plain text titles, create an app in the Spotify Developer Dashboard and set `SPOTIFY_CLIENT_ID` and `SPOTIFY_CLIENT_SECRET` in `.env`. `SPOTIFY_MARKET` defaults to `ID`; change it to the desired two-letter market code. Direct Spotify track links can use Spotify's oEmbed title lookup if the Web API track endpoint is unavailable. Without credentials, plain title searches continue from the external library to YouTube. Spotify Development Mode currently requires the app owner to have Spotify Premium and limits an app to five users; the bot uses server-to-server Client Credentials for catalog search, not Spotify playback. See [Spotify Search](https://developer.spotify.com/documentation/web-api/reference/search), [Spotify oEmbed](https://developer.spotify.com/documentation/embeds/reference/oembed), [Client Credentials](https://developer.spotify.com/documentation/web-api/tutorials/client-credentials-flow), and the [Development Mode migration guide](https://developer.spotify.com/documentation/web-api/tutorials/february-2026-migration-guide).

## Command permissions

Server administrators with **Manage Server** can use `/command-permission set` to enable or disable a command for `Everyone` or a selected role. To restrict a command to selected roles, disable it for Everyone, then enable it for each allowed role. Role settings override the Everyone setting. Use `/command-permission channel` to enable or disable a slash or music prefix command for all text/voice channels or a specific channel. Repeat the specific-channel setting to configure several channels; a specific channel overrides the type-wide setting. Use `list` to view permissions and `clear` to restore a command's open default. Rules are stored per server in `data/command-permissions.json`.

## Struktur

Kode aplikasi berada di `src/`, dipisah menjadi `core`, `modules`, `database`, `shared`, dan `config`. Schema dan migrasi berada di `prisma/`; dokumentasi tambahan di `docs/`; pengujian disiapkan di `tests/`.
