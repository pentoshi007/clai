import { createHash } from "node:crypto";
import { BinarySpool, type BinaryArtifact } from "./binary-artifact.js";
import { createBodyDecoder, looksLikeHtml, type BodyDecoder } from "./decode.js";
import { FetchSpool, type FetchText } from "./fetch-text.js";
import { ReadablePage } from "./readable.js";
import { MAX_MAX_BYTES, type ResponseMode } from "./types.js";

function isBinaryContentType(contentType: string): boolean {
  const ct = contentType.toLowerCase().trim();
  if (ct.includes("image/svg+xml")) return false;
  return (
    ct.startsWith("image/") ||
    ct.startsWith("video/") ||
    ct.startsWith("audio/") ||
    ct.startsWith("application/octet-stream") ||
    ct.startsWith("application/zip") ||
    ct.startsWith("application/pdf") ||
    ct.startsWith("application/x-")
  );
}

function isTextualContentType(contentType: string): boolean {
  const ct = contentType.toLowerCase().split(";", 1)[0]?.trim() ?? "";
  return (
    ct.startsWith("text/") ||
    ct === "image/svg+xml" ||
    ct === "application/json" ||
    ct.endsWith("+json") ||
    ct === "application/xml" ||
    ct.endsWith("+xml") ||
    ct === "application/javascript" ||
    ct === "application/x-javascript" ||
    ct === "application/x-www-form-urlencoded"
  );
}

function isBinaryContent(body: Buffer): boolean {
  const sample = body.subarray(0, 2_048);
  let nonPrintableCount = 0;
  for (const byte of sample) {
    if (byte === 0) return true;
    if (byte < 32 && byte !== 9 && byte !== 10 && byte !== 13) {
      nonPrintableCount += 1;
      if (nonPrintableCount > 5) return true;
    }
  }
  return false;
}

const CHUNK_BYTES = 16 * 1024;

interface CaptureOptions {
  url: string;
  mode: ResponseMode;
  contentType: string;
  binary?: boolean | undefined;
  maxBytes: number;
  inlineBytes: number;
  signal: AbortSignal;
}

export interface CapturedBody extends FetchText {
  bytesReceived: number;
  truncated: boolean;
  sha256: string;
  binary: boolean;
  binaryArtifact?: BinaryArtifact | undefined;
  charset: string;
  charsetSource: BodyDecoder["charsetSource"];
  unsupportedCharset?: string | undefined;
  sample: string;
}

async function* bodyChunks(source: AsyncIterable<Uint8Array>, options: CaptureOptions) {
  let remaining = options.maxBytes + 1;
  let buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  let offset = 0;
  for await (const bytes of source) {
    options.signal.throwIfAborted();
    let start = 0;
    while (start < bytes.length && remaining) {
      const size = Math.min(bytes.length - start, CHUNK_BYTES - offset, remaining);
      buffer.set(bytes.subarray(start, start + size), offset);
      remaining -= size;
      start += size;
      offset += size;
      if (offset !== CHUNK_BYTES) continue;
      yield buffer;
      buffer = Buffer.allocUnsafe(CHUNK_BYTES);
      offset = 0;
    }
    if (!remaining) break;
  }
  if (offset) yield buffer.subarray(0, offset);
}

function binaryBody(sample: Buffer, type: string, decoder: BodyDecoder): boolean {
  if (isTextualContentType(type) || decoder.charsetSource === "bom") return false;
  return isBinaryContentType(type) || isBinaryContent(sample);
}

class BodyReader {
  private readonly hash = createHash("sha256");
  private readonly spool: FetchSpool;
  private received = 0;
  private truncated = false;
  private decoding: BodyDecoder | undefined;
  private binary = false;
  private binarySpool: BinarySpool | undefined;
  private html: ReadablePage | undefined;
  private sample = "";

  constructor(private readonly options: CaptureOptions) {
    this.spool = new FetchSpool(options.inlineBytes);
  }

  private initialize(sample: Buffer): BodyDecoder {
    const { contentType, mode, url } = this.options;
    const decoding = createBodyDecoder(sample, contentType);
    this.binary = this.options.binary === true || binaryBody(sample, contentType, decoding);
    if (this.binary) this.binarySpool = new BinarySpool(contentType);
    if (mode === "readable" && !this.binary && looksLikeHtml(sample, contentType)) {
      this.html = new ReadablePage(url);
    }
    return decoding;
  }

  private async consume(chunk: Buffer): Promise<void> {
    const bytes = chunk.subarray(0, this.options.maxBytes - this.received);
    this.truncated = bytes.length < chunk.length;
    if (this.truncated && this.options.maxBytes === MAX_MAX_BYTES) {
      throw new Error(`Response exceeds the ${MAX_MAX_BYTES}-byte safety limit; request a smaller range or set maxBytes`);
    }
    this.received += bytes.length;
    this.hash.update(bytes);
    this.decoding ??= this.initialize(bytes);
    if (this.binarySpool) return this.binarySpool.write(bytes);
    const text = this.decoding.decoder.decode(bytes, { stream: true });
    if (this.sample.length < 8_000) this.sample += text.slice(0, 8_000 - this.sample.length);
    await this.spool.write(this.html ? this.html.write(text) : text);
  }

  async read(source: AsyncIterable<Uint8Array>): Promise<CapturedBody> {
    try {
      for await (const chunk of bodyChunks(source, this.options)) {
        await this.consume(chunk);
        if (this.binarySpool?.blocked) break;
      }
      this.options.signal.throwIfAborted();
      const decoding = this.decoding ?? this.initialize(Buffer.alloc(0));
      const final = decoding.decoder.decode();
      await this.spool.write(this.html ? this.html.write(final) + this.html.end() : final);
      const rendered = await this.spool.finish();
      const binaryArtifact = await this.binarySpool?.finish();
      this.options.signal.throwIfAborted();
      return {
        ...rendered,
        bytesReceived: this.received,
        truncated: this.truncated,
        sha256: this.hash.digest("hex"),
        charset: decoding.decoder.encoding,
        charsetSource: decoding.charsetSource,
        unsupportedCharset: decoding.unsupportedCharset,
        binary: this.binary,
        binaryArtifact,
        sample: this.sample,
      };
    } catch (error) {
      await this.spool.discard();
      await this.binarySpool?.discard();
      throw error;
    }
  }
}

export function captureBody(source: AsyncIterable<Uint8Array>, options: CaptureOptions): Promise<CapturedBody> {
  return new BodyReader(options).read(source);
}
