import { EventEmitter } from "node:events";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import type { ClientRequest } from "node:http";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { updateConfig } from "../../src/store/config.js";
import { webFetch } from "../../src/tools/web/fetch.js";

const url = "https://example.test/files/report";
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "clai-binary-fetch-"));
  vi.stubEnv("CLAI_ARTIFACT_DIR", dir);
});

afterEach(async () => {
  updateConfig({ privateMode: false });
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

function serve(chunks: Iterable<Buffer> | AsyncIterable<Buffer>, headers: Record<string, string>) {
  const httpsRequest = vi.fn(() => {
    const res = Object.assign(Readable.from(chunks), { statusCode: 200, headers });
    const req = Object.assign(new EventEmitter(), { end: () => req.emit("response", res) });
    return req as ClientRequest;
  });
  const core = { httpsRequest, dnsLookup: async () => ({ address: "93.184.216.34", family: 4 }) };
  return webFetch({ url }, { core });
}

function savedPath(output: string): string {
  const match = / saved to (\S+) \(/.exec(output);
  if (!match?.[1]) throw new Error(`no saved path in: ${output}`);
  return match[1];
}

const PDF = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.from([0, 1, 2, 255, 254]), Buffer.from("\n%%EOF")]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);

describe("binary web.fetch bodies", () => {
  it("saves a PDF with its exact bytes and reports path, size and hash", async () => {
    const result = await serve([PDF], { "content-type": "application/pdf" });
    expect(result.ok).toBe(true);
    expect(result.output).toContain("Binary content (application/pdf) saved to ");
    expect(result.output).toContain(`(${PDF.length} bytes, sha256 `);
    const path = savedPath(result.output);
    expect(extname(path)).toBe(".pdf");
    expect(await readFile(path)).toEqual(PDF);
    expect(result.output).not.toContain("%%EOF");
  });

  it("joins a chunked PNG into one file and keeps its bytes out of the output", async () => {
    const result = await serve([PNG.subarray(0, 5), PNG.subarray(5)], { "content-type": "image/png" });
    expect(result.ok).toBe(true);
    const path = savedPath(result.output);
    expect(extname(path)).toBe(".png");
    expect(await readFile(path)).toEqual(PNG);
    expect(result.output).not.toContain("IHDR");
  });

  it("saves sniffed binary that has no content type", async () => {
    const elf = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 1, 2]);
    const result = await serve([elf], {});
    expect(result.ok).toBe(true);
    expect(result.output).toContain("Binary content (unknown) saved to ");
    const path = savedPath(result.output);
    expect(extname(path)).toBe(".bin");
    expect(await readFile(path)).toEqual(elf);
  });

  it("still refuses binary content in private mode and writes nothing", async () => {
    updateConfig({ privateMode: true });
    const result = await serve([PDF], { "content-type": "application/pdf" });
    expect(result.ok).toBe(false);
    expect(result.output).toContain(
      "Refusing binary content type: application/pdf (private mode prevents saving it to a file)",
    );
    expect(await readdir(dir)).toEqual([]);
  });

  it("removes the partial file when the binary stream fails", async () => {
    async function* failing() {
      yield PNG;
      throw new Error("connection interrupted");
    }
    const result = await serve(failing(), { "content-type": "image/png" });
    expect(result.ok).toBe(false);
    expect(result.output).toContain("connection interrupted");
    expect(await readdir(dir)).toEqual([]);
  });
});
