/**
 * Device pictures for the web app, as the Zigbee2MQTT frontend shows them:
 * a device's own icon, else the picture of its model from zigbee2mqtt.io,
 * else its vendor's logo, unless Zigbee2MQTT 2.0 or later says it supports
 * the device natively.
 *
 * Boats are often offline, so pictures from zigbee2mqtt.io are fetched by
 * the plugin and kept on disk; once seen, a picture shows without internet.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const IMAGE_ORIGIN = "https://www.zigbee2mqtt.io/images";

export type ImageKind = "devices" | "vendors";

export function isImageKind(kind: string): kind is ImageKind {
  return kind === "devices" || kind === "vendors";
}

/** What Zigbee2MQTT's bridge/devices reports about a device's definition. */
export interface ImageDefinition {
  model?: string;
  vendor?: string;
  /** "native", "generated" or "external"; missing before Zigbee2MQTT 2.0. */
  source?: string;
  /** The device's own icon: a URL, a data URL or `device_icons/<file>`. */
  icon?: string;
}

/** Zigbee2MQTT's picture name for a model or vendor (its frontend's rule). */
export function imageFileName(name: string): string {
  return `${name.replace(/:|\s|\//g, "-")}.png`;
}

/**
 * An icon in Zigbee2MQTT's `device_icons` directory: one set by name in its
 * configuration, or an upload it saved as `<md5>.<subtype>`, where an SVG's
 * subtype is `svg+xml`. A bare name, so no path leaves the directory.
 */
const ICON_FILE_PATTERN =
  /^[a-z0-9][a-z0-9_-]*(?:\.[a-z0-9_-]+)*\.([a-z0-9]+(?:\+xml)?)$/i;

/**
 * Where the web app should look for a device's picture, best first. The
 * page adds its own neutral picture at the end.
 */
export function deviceImageUrls(
  apiBase: string,
  networkId: string,
  definition: ImageDefinition | null | undefined,
): string[] {
  if (!definition) return [];
  const urls: string[] = [];
  const icon = definition.icon;
  if (icon !== undefined && icon !== "") {
    const saved = icon.startsWith("device_icons/")
      ? icon.slice("device_icons/".length)
      : undefined;
    if (saved !== undefined && ICON_FILE_PATTERN.test(saved)) {
      urls.push(
        `${apiBase}/networks/${encodeURIComponent(networkId)}/device-icons/` +
          encodeURIComponent(saved),
      );
    } else if (/^(?:https?:\/\/|data:image\/)/i.test(icon)) {
      urls.push(icon);
    }
  }
  if (definition.model) {
    urls.push(
      `${apiBase}/images/devices/${encodeURIComponent(imageFileName(definition.model))}`,
    );
  }
  if (definition.source !== "native" && definition.vendor) {
    urls.push(
      `${apiBase}/images/vendors/${encodeURIComponent(imageFileName(definition.vendor))}`,
    );
  }
  return urls;
}

/** A picture name the image routes accept: no path, no hidden file. */
export function isImageFileName(file: string): boolean {
  return (
    file.length > 4 &&
    file.length <= 200 &&
    file.endsWith(".png") &&
    !file.startsWith(".") &&
    !/[/\\\0]/.test(file)
  );
}

const ICON_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  "svg+xml": "image/svg+xml",
};

/**
 * An icon Zigbee2MQTT saved in a network's data directory, which only
 * exists for a Zigbee2MQTT the plugin runs.
 */
export async function readDeviceIcon(
  dataDir: string,
  networkId: string,
  file: string,
): Promise<{ body: Buffer; type: string } | undefined> {
  if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(networkId)) return undefined;
  const match = ICON_FILE_PATTERN.exec(file);
  const type = ICON_TYPES[match?.[1]?.toLowerCase() ?? ""];
  if (type === undefined) return undefined;
  try {
    const body = await readFile(
      join(dataDir, "networks", networkId, "device_icons", file),
    );
    return { body, type };
  } catch {
    return undefined;
  }
}

export type FetchLike = (
  url: string,
  init: { signal: AbortSignal },
) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  body: ReadableStream<Uint8Array> | null;
}>;

export interface ImageCacheOptions {
  fetch?: FetchLike;
  now?: () => number;
}

/** A kept picture is fetched again after this, if zigbee2mqtt.io answers. */
export const IMAGE_MAX_AGE_MS = 30 * 24 * 3600_000;
/** How long a picture zigbee2mqtt.io does not have is not asked for again. */
export const MISSING_RETRY_MS = 24 * 3600_000;
/**
 * How long to leave zigbee2mqtt.io alone after it could not be reached;
 * shorter than the web app's retry, so its next try asks again.
 */
export const OFFLINE_RETRY_MS = 30_000;
const FETCH_TIMEOUT_MS = 10_000;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
/** Bounds the memory a stream of unknown picture names can take. */
const MAX_REMEMBERED = 1000;

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

/**
 * Pictures from zigbee2mqtt.io, kept on disk. A kept picture is served even
 * when it could not be refreshed.
 */
export class ImageCache {
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  /** Until when a picture is not asked for again, by cache key. */
  private readonly retryAfter = new Map<string, number>();
  private readonly inFlight = new Map<string, Promise<Buffer | undefined>>();
  private readonly refreshing = new Set<string>();

  constructor(
    private readonly dir: string,
    options: ImageCacheOptions = {},
  ) {
    this.fetchImpl = options.fetch ?? (fetch as unknown as FetchLike);
    this.now = options.now ?? Date.now;
  }

  /** The picture, or undefined when there is none to show. */
  get(kind: ImageKind, file: string): Promise<Buffer | undefined> {
    if (!isImageFileName(file)) return Promise.resolve(undefined);
    const key = `${kind}/${file}`;
    let pending = this.inFlight.get(key);
    if (pending === undefined) {
      pending = this.load(kind, file, key).finally(() =>
        this.inFlight.delete(key),
      );
      this.inFlight.set(key, pending);
    }
    return pending;
  }

  private async load(
    kind: ImageKind,
    file: string,
    key: string,
  ): Promise<Buffer | undefined> {
    // Hashed, so any model name makes a safe file name.
    const path = join(
      this.dir,
      kind,
      `${createHash("sha256").update(file).digest("hex").slice(0, 32)}.png`,
    );
    let kept: Buffer | undefined;
    let keptAt = 0;
    try {
      const info = await stat(path);
      kept = await readFile(path);
      keptAt = info.mtimeMs;
    } catch {
      kept = undefined;
    }
    const now = this.now();
    if (kept !== undefined && now - keptAt < IMAGE_MAX_AGE_MS) return kept;
    if ((this.retryAfter.get(key) ?? 0) > now) return kept;
    if (kept !== undefined) {
      // An old picture shows at once; a slow link must not hold it up.
      if (!this.refreshing.has(key)) {
        this.refreshing.add(key);
        void this.refresh(kind, file, key, path, now)
          .catch(() => undefined)
          .finally(() => this.refreshing.delete(key));
      }
      return kept;
    }
    return this.refresh(kind, file, key, path, now);
  }

  private async refresh(
    kind: ImageKind,
    file: string,
    key: string,
    path: string,
    now: number,
  ): Promise<Buffer | undefined> {
    const fetched = await this.download(kind, file);
    if (fetched === "missing" || fetched === "offline") {
      this.remember(
        key,
        now + (fetched === "missing" ? MISSING_RETRY_MS : OFFLINE_RETRY_MS),
      );
      return undefined;
    }
    this.retryAfter.delete(key);
    try {
      await mkdir(join(this.dir, kind), { recursive: true });
      const tmp = `${path}.${process.pid}.tmp`;
      await writeFile(tmp, fetched);
      await rename(tmp, path);
    } catch {
      // Served anyway; kept next time the disk allows.
    }
    return fetched;
  }

  private remember(key: string, until: number): void {
    if (this.retryAfter.size >= MAX_REMEMBERED) {
      const now = this.now();
      for (const [k, at] of this.retryAfter) {
        if (at <= now) this.retryAfter.delete(k);
      }
      // Still full: forget the oldest, which costs at most one more fetch.
      const oldest = this.retryAfter.keys().next();
      if (this.retryAfter.size >= MAX_REMEMBERED && !oldest.done) {
        this.retryAfter.delete(oldest.value);
      }
    }
    this.retryAfter.set(key, until);
  }

  private async download(
    kind: ImageKind,
    file: string,
  ): Promise<Buffer | "missing" | "offline"> {
    const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
    try {
      const res = await this.fetchImpl(
        `${IMAGE_ORIGIN}/${kind}/${encodeURIComponent(file)}`,
        { signal },
      );
      if (res.status !== 200) {
        // Releases the connection now rather than at the timeout.
        await res.body?.cancel().catch(() => undefined);
        return res.status === 404 || res.status === 410 ? "missing" : "offline";
      }
      const length = Number(res.headers.get("content-length") ?? "0");
      if (length > MAX_IMAGE_BYTES || res.body === null) {
        await res.body?.cancel().catch(() => undefined);
        return "missing";
      }
      const body = await readLimited(res.body, MAX_IMAGE_BYTES);
      // Captive portals and error pages answer 200 with HTML.
      if (
        body === undefined ||
        !body.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
      ) {
        return "offline";
      }
      return body;
    } catch {
      return "offline";
    }
  }
}

/** The whole stream, or undefined once it runs past `limit` bytes. */
async function readLimited(
  stream: ReadableStream<Uint8Array>,
  limit: number,
): Promise<Buffer | undefined> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    size += value.length;
    if (size > limit) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
}
