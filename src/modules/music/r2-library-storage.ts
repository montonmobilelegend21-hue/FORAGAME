import { readFile } from "node:fs/promises";
import path from "node:path";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

interface ManifestTrack { title: string; url: string }
interface MusicManifest { tracks: ManifestTrack[] }

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} belum diatur pada environment bot.`);
  return value;
}

function encodedKey(value: string): string {
  return value.split("/").map((part) => encodeURIComponent(part)
    .replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/%[0-9a-f]{2}/gi, (escape) => escape.toUpperCase())).join("/");
}

async function signedPut(key: string, body: Buffer, contentType: string): Promise<void> {
  const accountId = required("R2_ACCOUNT_ID");
  const bucket = required("R2_BUCKET_NAME");
  const accessKey = required("R2_ACCESS_KEY_ID");
  const secretKey = required("R2_SECRET_ACCESS_KEY");
  const client = new S3Client({
    region: "auto",
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: accessKey, secretAccessKey: secretKey },
  });
  try {
    await client.send(new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: body,
      ContentType: contentType,
    }), { abortSignal: AbortSignal.timeout(120_000) });
  } catch (error) {
    const details = error instanceof Error ? error.message : String(error);
    throw new Error(`Upload R2 gagal untuk ${key}: ${details}`);
  } finally {
    client.destroy();
  }
}

function parseManifest(value: unknown): MusicManifest {
  if (Array.isArray(value)) return { tracks: value as ManifestTrack[] };
  if (typeof value === "object" && value !== null && "tracks" in value && Array.isArray(value.tracks)) {
    return { tracks: value.tracks as ManifestTrack[] };
  }
  throw new Error("Manifest musik R2 harus berupa array atau object dengan array tracks.");
}

export async function uploadTrackToR2(filePath: string, title: string): Promise<string> {
  const baseUrl = required("R2_PUBLIC_BASE_URL").replace(/\/+$/, "");
  const manifestUrl = required("MUSIC_LIBRARY_INDEX_URL");
  const manifestResponse = await fetch(manifestUrl, { signal: AbortSignal.timeout(15_000) });
  if (!manifestResponse.ok) throw new Error(`Manifest R2 tidak dapat dibaca (HTTP ${manifestResponse.status}); lagu belum diunggah.`);
  const manifest = parseManifest(JSON.parse(await manifestResponse.text()));
  const fileName = path.basename(filePath);
  const key = `Music/${fileName}`;
  const mediaUrl = `${baseUrl}/${encodedKey(key)}`;
  const prior = manifest.tracks.find((track) => track.url === mediaUrl || track.title.trim().toLowerCase() === title.trim().toLowerCase());
  if (prior) throw new Error(`Lagu mirip sudah tercantum di manifest R2: ${prior.title}.`);

  const audio = await readFile(filePath);
  await signedPut(key, audio, "audio/mpeg");
  manifest.tracks.push({ title, url: mediaUrl });
  await signedPut("index.json", Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8"), "application/json; charset=utf-8");
  return mediaUrl;
}
