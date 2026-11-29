import { spawn } from "node:child_process";
import { Readable } from "node:stream";

const apiBase = "https://api.audius.co/v1";
const playlistUrl = process.env.AUDIUS_PLAYLIST_URL?.trim();
const apiKey = process.env.AUDIUS_API_KEY?.trim();
const ffmpegPath = process.env.FFMPEG_PATH?.trim() || "ffmpeg";
const audioSeconds = parseBoundedInteger(process.env.SPIKE_AUDIO_SECONDS, 12, 1, 30);
const timeoutMs = parseBoundedInteger(process.env.SPIKE_REQUEST_TIMEOUT_MS, 15_000, 1_000, 60_000);
const pageSize = 100;
const maxPages = 100;

function parseBoundedInteger(raw, fallback, min, max) {
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`Configuration value must be an integer from ${min} to ${max}.`);
  }
  return value;
}

function safeLocation(raw) {
  try {
    const url = new URL(raw);
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch {
    return "<unavailable>";
  }
}

function errorLabel(error) {
  if (error?.name === "TimeoutError" || error?.name === "AbortError") return "timeout";
  if (error instanceof TypeError) return "network-or-response-error";
  return error instanceof Error ? error.name : "unknown-error";
}

async function audiusFetch(path, query = {}) {
  const url = new URL(`${apiBase}${path}`);
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
  }
  if (apiKey) url.searchParams.set("app_name", "foragame_music_spike");

  const headers = apiKey ? { "x-api-key": apiKey } : {};
  let response;
  try {
    response = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    console.error(`Audius request failed (${errorLabel(error)}).`);
    throw error;
  }

  if (!response.ok) {
    console.error(`Audius request returned HTTP ${response.status} at ${safeLocation(response.url)}.`);
    if (response.status === 429) console.error("Rate limit response received; stop and respect the provider's retry guidance.");
    await response.body?.cancel().catch(() => {});
    throw new Error(`Audius HTTP ${response.status}`);
  }

  return response;
}

async function audiusJson(path, query = {}) {
  const response = await audiusFetch(path, query);
  try {
    return await response.json();
  } catch (error) {
    console.error(`Audius returned invalid JSON at ${safeLocation(response.url)} (${errorLabel(error)}).`);
    throw error;
  }
}

function requireData(payload, label) {
  if (!payload || !Object.hasOwn(payload, "data")) {
    throw new Error(`Audius response did not contain ${label}.`);
  }
  return payload.data;
}

async function resolvePlaylist(input) {
  const submitted = new URL(input);
  if (submitted.protocol !== "https:" || !/(^|\.)audius\.co$/i.test(submitted.hostname)) {
    throw new Error("Playlist URL must use HTTPS on audius.co.");
  }
  const data = requireData(await audiusJson("/resolve", { url: submitted.toString() }), "resolved playlist data");
  if (!data || typeof data !== "object" || !data.id || data.playlistName === undefined && data.playlist_name === undefined) {
    throw new Error("Resolved URL did not identify a playlist. Check the URL and use a playlist link.");
  }
  return {
    id: String(data.id),
    name: String(data.playlistName ?? data.playlist_name),
    permalink: typeof data.permalink === "string" ? data.permalink : input,
  };
}

async function getPlaylistTracks(playlistId) {
  const allTracks = [];
  let page = 0;
  while (page < maxPages) {
    const payload = await audiusJson(`/playlists/${encodeURIComponent(playlistId)}/tracks`, {
      limit: pageSize,
      offset: page * pageSize,
    });
    const data = requireData(payload, "track list");
    if (!Array.isArray(data)) throw new Error("Playlist track response was not an array.");
    allTracks.push(...data);
    console.log(`Playlist page ${page + 1}: ${data.length} track(s).`);
    if (data.length < pageSize) return { tracks: allTracks, complete: true };
    page += 1;
  }
  return { tracks: allTracks, complete: false };
}

function trackIsStreamable(track) {
  return track?.isStreamable === true || track?.is_streamable === true;
}

async function checkFfmpeg() {
  const result = await runProcess(ffmpegPath, ["-hide_banner", "-encoders"], { collectStdout: true });
  if (!/\blibopus\b/.test(result.stdout)) {
    throw new Error("FFmpeg is present but does not list the libopus encoder.");
  }
  console.log(`FFmpeg is available and libopus encoder is present (${ffmpegPath}).`);
}

function runProcess(command, args, { input, collectStdout = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: [input ? "pipe" : "ignore", "pipe", "pipe"] });
    const stderrParts = [];
    const stdoutParts = [];
    let stdoutBytes = 0;
    child.stdout.on("data", (chunk) => {
      stdoutBytes += chunk.length;
      if (collectStdout) stdoutParts.push(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderrParts.push(chunk);
      if (Buffer.concat(stderrParts).length > 64 * 1024) stderrParts.shift();
    });

    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 2_000).unref();
    }, timeoutMs + audioSeconds * 2_000);
    timer.unref();

    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      const stderr = Buffer.concat(stderrParts).toString("utf8");
      if (code !== 0) {
        const lines = stderr.split(/\r?\n/).filter(Boolean);
        reject(new Error(`FFmpeg exited (${signal ?? code}); ${lines.slice(-4).join(" | ").slice(0, 600) || "no diagnostic"}`));
        return;
      }
      resolve({ stdout: Buffer.concat(stdoutParts).toString("utf8"), stdoutBytes, stderr });
    });
    if (input) {
      child.stdin.on("error", (error) => {
        if (error.code !== "EPIPE") reject(error);
      });
      input.pipe(child.stdin);
    }
  });
}

async function main() {
  if (!playlistUrl) {
    throw new Error("Set AUDIUS_PLAYLIST_URL in the process environment to an authorized Audius playlist.");
  }

  await checkFfmpeg();

  const playlist = await resolvePlaylist(playlistUrl);
  console.log(`Resolved playlist: ${playlist.name} (ID ${playlist.id}).`);

  const result = await getPlaylistTracks(playlist.id);
  console.log(`Tracks retrieved: ${result.tracks.length}; pagination complete: ${result.complete ? "yes" : "no (100-page safety limit)"}.`);
  if (result.tracks.length === 0) throw new Error("Playlist contains no tracks.");

  const firstTrack = result.tracks[0];
  if (!firstTrack?.id) throw new Error("First playlist entry has no track ID.");

  const track = requireData(await audiusJson(`/tracks/${encodeURIComponent(String(firstTrack.id))}`), "track metadata");
  if (!track || typeof track !== "object") throw new Error("Track metadata response is invalid.");
  const streamable = trackIsStreamable(track);
  console.log(`Track metadata: ${String(track.title ?? "(untitled)")} — ${String(track.user?.name ?? "unknown artist")}; streamable: ${streamable ? "yes" : "no"}.`);
  if (!streamable) throw new Error("Selected track is not marked streamable; no stream request was made.");
  if (track.isStreamGated === true || track.is_stream_gated === true) {
    throw new Error("Selected track is stream-gated; this spike will not attempt to bypass its gate.");
  }

  const streamResponse = await audiusFetch(`/tracks/${encodeURIComponent(String(track.id))}/stream`, { no_redirect: "false" });
  const contentType = streamResponse.headers.get("content-type") ?? "unknown";
  console.log(`Stream request succeeded: HTTP ${streamResponse.status}; content type ${contentType}; endpoint host ${safeLocation(streamResponse.url)}.`);

  const ffmpegArgs = [
    "-hide_banner", "-loglevel", "warning", "-nostdin",
    "-i", "pipe:0",
    "-t", String(audioSeconds),
    "-vn", "-ac", "2", "-ar", "48000",
    "-c:a", "libopus", "-b:a", "128k",
    "-f", "ogg", "pipe:1",
  ];
  const encodePromise = runProcess(ffmpegPath, ffmpegArgs, {
    input: streamResponse.body ? Readable.fromWeb(streamResponse.body) : null,
  });
  try {
    const encoded = await encodePromise;
    if (encoded.stdoutBytes === 0) throw new Error("FFmpeg completed without producing Opus output.");
    console.log(`FFmpeg Opus conversion succeeded: ${encoded.stdoutBytes} bytes produced for up to ${audioSeconds}s, then discarded (no audio file written).`);
  } catch (error) {
    await streamResponse.body?.cancel().catch(() => {});
    console.error(`FFmpeg stream conversion failed (${errorLabel(error)}): ${error instanceof Error ? error.message : "unknown error"}`);
    throw error;
  }

  console.log("SPIKE COMPLETE. This validates only the tested playlist/track and current API response.");
}

main().catch((error) => {
  console.error(`SPIKE FAILED: ${error instanceof Error ? error.message : "unknown error"}`);
  process.exitCode = 1;
});
