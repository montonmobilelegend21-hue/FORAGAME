# Audius + FFmpeg spike

This isolated development spike uses Node.js built-in `fetch` and `child_process`; it does not add project dependencies or import production modules. It resolves one Audius playlist, fetches its tracks page by page, checks track metadata, resolves the first streamable track's stream endpoint, and asks FFmpeg to encode a short sample as Ogg/Opus. FFmpeg output is consumed and discarded in memory; no audio file is written.

## Prerequisites

- Node.js 24 (same runtime family as the project).
- FFmpeg available as `ffmpeg` on `PATH`, or set `FFMPEG_PATH` to the executable path. The script checks for the `libopus` encoder before testing.
- An Audius playlist URL for a track whose use has been authorized for the intended Discord community. Public API availability alone is not proof of permission to rebroadcast a track.
- Optional Audius API key set as `AUDIUS_API_KEY`; it is read only from the process environment and never printed. Do not provide a bearer token or API secret for this read-only spike.

## Windows PowerShell

Install a trusted FFmpeg build and ensure `ffmpeg.exe` is on PATH, or set `FFMPEG_PATH` for the current shell. Set `AUDIUS_PLAYLIST_URL` and optionally `AUDIUS_API_KEY` in the shell without putting credentials in source control. Then run:

```powershell
node .\dev-spikes\audius-ffmpeg\spike.mjs
```

## Linux VPS

Install FFmpeg from the distribution package repository (for Debian/Ubuntu, `sudo apt install ffmpeg`), confirm `ffmpeg` is on PATH and includes `libopus`, then set `AUDIUS_PLAYLIST_URL` and optional `AUDIUS_API_KEY` in the service environment and run:

```sh
node ./dev-spikes/audius-ffmpeg/spike.mjs
```

No OS-specific process or media pipeline behavior is used. `FFMPEG_PATH` is optional on both systems.

## Safety and limits

- The script does not bypass gates or retry a forbidden/non-streamable track. It tests only the first track explicitly marked streamable.
- `SPIKE_AUDIO_SECONDS` sets the maximum Opus sample duration (default 12 seconds; range 1–30).
- `SPIKE_REQUEST_TIMEOUT_MS` sets per-request timeout (default 15 seconds).
- The default page size is 100 and the script stops after 100 pages as a safety limit; it reports if the API indicates additional pages.
- Logs contain counts, status codes, sanitized host/path, and error categories, never API key, secret, authorization headers, query strings, or signed stream URLs.
- This spike is not production Music Core and does not use Prisma or Discord Voice.
