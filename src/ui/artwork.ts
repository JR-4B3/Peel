import { NativeImage } from "@opentui/core";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { cacheDir } from "../config";

const size = 240;
// Decoded covers take about 230 KB each. 64 cover a full grid of tiles and the player.
const capacity = 64;
const images = new Map<string, Promise<NativeImage | undefined>>();
// A cover that failed to load is asked for again after this long.
let retryAfter = 30000;
export function retryArtworkAfter(ms = 30000) { retryAfter = ms; }

// Apple artwork URLs are templates ({w}x{h}bb.{f}) or already sized library URLs.
export function artworkUrl(template: string, pixels = size) {
  return template.replace("{w}x{h}", `${pixels}x${pixels}`).replace("{f}", "jpg").replace(/\/\d+x\d+(\w*)\.(png|jpe?g|webp)$/, `/${pixels}x${pixels}$1.jpg`);
}

// Artwork URLs also come from other devices. Covers load only from Apple's image servers over
// HTTPS, through at most three redirects to the same servers, so a device cannot make Peel request
// a service on this computer or its network. A 3000-pixel cover is about 2 MB.
const maxBytes = 16 * 1024 * 1024;
// Tests serve covers from a local server.
let testOrigin: string | undefined;
export function allowArtworkOrigin(origin?: string) { testOrigin = origin; }
export function artworkHost(url: string) {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return false; }
  if (testOrigin && parsed.origin === testOrigin) return true;
  const host = parsed.hostname.toLowerCase();
  return parsed.protocol === "https:" && !parsed.username && !parsed.password && (parsed.port === "" || parsed.port === "443")
    && ["mzstatic.com", "apple.com", "apple-cloudkit.com", "icloud-content.com"].some(domain => host === domain || host.endsWith(`.${domain}`));
}

async function download(url: string) {
  const signal = AbortSignal.timeout(15000);
  for (let hop = 0; hop <= 3; hop++) {
    if (!artworkHost(url)) return undefined;
    const response = await fetch(url, { signal, redirect: "manual" });
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location) { url = new URL(location, url).href; continue; }
    if (!response.ok || !response.body || Number(response.headers.get("content-length") ?? 0) > maxBytes) return undefined;
    const reader = response.body.getReader(), parts: Uint8Array[] = [];
    let total = 0;
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      total += part.value.byteLength;
      if (total > maxBytes) { await reader.cancel().catch(() => {}); return undefined; }
      parts.push(part.value);
    }
    return new Uint8Array(Buffer.concat(parts));
  }
  return undefined;
}

async function fetchCover(url: string, dir = join(cacheDir, "artwork")) {
  const file = join(dir, `${new Bun.CryptoHasher("sha1").update(url).digest("hex")}.jpg`);
  let bytes: Uint8Array;
  try { bytes = new Uint8Array(await readFile(file)); }
  catch {
    const response = await download(url);
    if (!response) return undefined;
    bytes = response;
    await mkdir(dir, { recursive: true }).then(() => writeFile(file, bytes)).catch(() => {});
  }
  return NativeImage.decode(bytes);
}

// Covers are shared between tiles and the player. Renderables retain their own reference.
export function cover(template?: string, dir = join(cacheDir, "artwork")): Promise<NativeImage | undefined> | undefined {
  if (!template) return undefined;
  const url = artworkUrl(template);
  let image = images.get(url);
  if (image) { images.delete(url); images.set(url, image); return image; }
  const loading = image = fetchCover(url, dir).catch(() => undefined);
  images.set(url, loading);
  void loading.then(loaded => { if (!loaded) setTimeout(() => { if (images.get(url) === loading) images.delete(url); }, retryAfter).unref(); });
  if (images.size > capacity) {
    const [oldest, evicted] = images.entries().next().value!;
    images.delete(oldest);
    void evicted.then(value => value?.dispose());
  }
  return image;
}

// Round up to whole hundreds so the disk cache keeps few copies of one cover.
export function largeCoverSize(pixels: number) {
  return Math.min(3000, Math.max(600, Math.ceil(pixels / 100) * 100));
}

// The enlarged cover skips the shared cache. Its caller owns and disposes the image.
export function largeCover(template: string, pixels: number, dir?: string) {
  const side = largeCoverSize(pixels);
  return fetchCover(artworkUrl(template, side), dir).catch(() => undefined);
}
