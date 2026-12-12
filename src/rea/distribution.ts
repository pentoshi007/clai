import { createHash, timingSafeEqual } from "node:crypto";
import { mkdir, open } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import semver from "semver";

const ORIGINS = new Set(["https://nodejs.org", "https://registry.npmjs.org"]);
const VERSION = /^\d+\.\d+\.\d+$/;
const STALL_TIMEOUT_MS = 60_000;
const PROGRESS_STEP_BYTES = 256 * 1024;

export interface NpmRelease {
  readonly name: string;
  readonly version: string;
  readonly tarball: string;
  readonly integrity: string;
  readonly nodeRange?: string;
}

export function officialUrl(value: string): URL {
  const url = new URL(value);
  if (!ORIGINS.has(url.origin) || url.username || url.password) {
    throw new Error(`Refusing unofficial download origin: ${url.origin}`);
  }
  return url;
}

type Progress = (received: number, total?: number) => void;

async function readDownload(
  url: string,
  limit: number,
  consume: (chunk: Uint8Array, offset: number, length: number) => void | Promise<void>,
  signal?: AbortSignal,
  onProgress?: Progress,
): Promise<number> {
  const stall = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const watch = (): void => {
    clearTimeout(timer);
    timer = setTimeout(
      () => stall.abort(new Error(`Download stalled: no data for ${STALL_TIMEOUT_MS / 1000}s (${url})`)),
      STALL_TIMEOUT_MS,
    );
  };
  watch();
  try {
    const response = await fetch(officialUrl(url), {
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, stall.signal]) : stall.signal,
      headers: { "User-Agent": "clai-rea-installer" },
    });
    if (!response.ok) throw new Error(`Download failed: HTTP ${response.status} (${url})`);
    const encoding = response.headers.get("content-encoding")?.toLowerCase();
    const declared = Number(response.headers.get("content-length"));
    const exact = !encoding || encoding === "identity";
    const length = exact && Number.isSafeInteger(declared) && declared > 0 ? declared : 0;
    if (declared > limit) {
      await response.body?.cancel();
      throw new Error(`Download exceeds ${limit} bytes`);
    }
    const reader = response.body?.getReader();
    if (!reader) throw new Error(`Empty download: ${url}`);
    let received = 0;
    let reported = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        watch();
        if (received + value.byteLength > limit) throw new Error(`Download exceeds ${limit} bytes`);
        if (length && received + value.byteLength > length) throw new Error("Download exceeds its declared length");
        await consume(value, received, length);
        received += value.byteLength;
        if (received - reported >= PROGRESS_STEP_BYTES) {
          reported = received;
          onProgress?.(received, length > 0 ? length : undefined);
        }
      }
      if (received === 0 || (length && received !== length)) throw new Error("Incomplete download");
      onProgress?.(received, length > 0 ? length : undefined);
      return received;
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchBytes(url: string, limit: number, signal?: AbortSignal, onProgress?: Progress): Promise<Buffer> {
  let exact: Buffer | undefined;
  const chunks: Uint8Array[] = [];
  const received = await readDownload(url, limit, (chunk, offset, length) => {
    if (length === 0) {
      chunks.push(chunk);
    } else {
      exact ??= Buffer.allocUnsafe(length);
      exact.set(chunk, offset);
    }
  }, signal, onProgress);
  return exact ?? Buffer.concat(chunks, received);
}

export async function fetchJson(url: string, signal?: AbortSignal): Promise<unknown> {
  return JSON.parse((await fetchBytes(url, 4 * 1024 * 1024, signal)).toString("utf8")) as unknown;
}

export function jsonObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid release metadata");
  return value as Record<string, unknown>;
}

export async function npmRelease(name: "rea-agents" | "npm", tag = "latest", signal?: AbortSignal): Promise<NpmRelease> {
  if (tag !== "latest" && !VERSION.test(tag)) throw new Error("Invalid package version");
  const metadata = jsonObject(await fetchJson(`https://registry.npmjs.org/${name}/${tag}`, signal));
  const dist = jsonObject(metadata.dist);
  if (metadata.name !== name || typeof metadata.version !== "string" || !VERSION.test(metadata.version) ||
      typeof dist.tarball !== "string" || typeof dist.integrity !== "string") {
    throw new Error(`Invalid official ${name} release metadata`);
  }
  const url = officialUrl(dist.tarball);
  if (url.origin !== "https://registry.npmjs.org" || !url.pathname.startsWith(`/${name}/-/`)) {
    throw new Error(`Invalid official ${name} package URL`);
  }
  const nodeRange = metadata.engines === undefined ? undefined : jsonObject(metadata.engines).node;
  if (nodeRange !== undefined && (typeof nodeRange !== "string" || semver.validRange(nodeRange) === null)) {
    throw new Error(`Invalid Node.js requirement for ${name} ${metadata.version}`);
  }
  return { name, version: metadata.version, tarball: url.href, integrity: dist.integrity, ...(nodeRange === undefined ? {} : { nodeRange }) };
}

function packageChecksum(integrity: string) {
  const match = /^sha(256|512)-([A-Za-z0-9+/]+={0,2})$/.exec(integrity);
  if (!match) throw new Error("A SHA-256 or SHA-512 package checksum is required");
  const hash = createHash(`sha${match[1]}`);
  const expected = Buffer.from(match[2]!, "base64");
  return {
    update(bytes: Uint8Array) { hash.update(bytes); },
    verify() {
      const actual = hash.digest();
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new Error("Downloaded package checksum mismatch");
    },
  };
}

export function verifyIntegrity(bytes: Buffer, integrity: string): void {
  const checksum = packageChecksum(integrity);
  checksum.update(bytes);
  checksum.verify();
}

export async function downloadReaPackage(release: NpmRelease, archive: string, signal?: AbortSignal, onProgress?: Progress): Promise<void> {
  const checksum = packageChecksum(release.integrity);
  const file = await open(archive, "wx", 0o600);
  try {
    await readDownload(release.tarball, 64 * 1024 * 1024, (chunk) => {
      checksum.update(chunk);
      return file.writeFile(chunk);
    }, signal, onProgress);
    checksum.verify();
  } finally {
    await file.close();
  }
}

export async function extractPackage(bytes: Buffer, destination: string, archiveRoot: string): Promise<void> {
  await mkdir(destination, { recursive: true, mode: 0o700 });
  const { Unpack } = await import("tar");
  let total = 0;
  let entries = 0;
  const unpack = new Unpack({
    cwd: destination, strip: 1, strict: true,
    preserveOwner: false, noMtime: true, maxDecompressionRatio: 200,
    filter: (path, entry) => {
      const parts = path.replace(/\\/g, "/").replace(/\/$/, "").split("/");
      if (parts[0] !== archiveRoot || parts.some((part) => !part || part === ".." || part === "." || /[:\0]/.test(part))) {
        unpack.abort(new Error("Unsafe path in downloaded archive"));
        return false;
      }
      if (!("type" in entry) || (entry.type !== "File" && entry.type !== "Directory")) return false;
      total += entry.size;
      entries += 1;
      if (total > 512 * 1024 * 1024 || entries > 30_000) {
        unpack.abort(new Error("Downloaded archive exceeds extraction limits"));
        return false;
      }
      return true;
    },
  });
  await pipeline(Readable.from([bytes]), unpack);
}
