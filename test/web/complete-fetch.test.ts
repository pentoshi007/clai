import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import type { ClientRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatToolContext } from "../../src/agent/tool-output-formatting.js";
import { fsRead } from "../../src/tools/fs.js";
import { httpFetch } from "../../src/tools/http.js";
import { webFetch } from "../../src/tools/web/fetch.js";
import type { WebFetchArgs } from "../../src/tools/web/types.js";

const url = "https://example.test/docs/";
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "clai-fetch-"));
  vi.stubEnv("CLAI_ARTIFACT_DIR", dir);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

function page(chunks: Iterable<Buffer> | AsyncIterable<Buffer>, headers: Record<string, string> = {}, statusCode = 200) {
  const httpsRequest = vi.fn(() => {
    const res = Object.assign(Readable.from(chunks), { statusCode, headers: { "content-type": "text/html", ...headers } });
    const req = Object.assign(new EventEmitter(), { end: () => req.emit("response", res) });
    return req as ClientRequest;
  });
  const core = { httpsRequest, dnsLookup: async () => ({ address: "93.184.216.34", family: 4 }) };
  return { httpsRequest, fetch: (args: Partial<WebFetchArgs> = {}) => webFetch({ url, ...args }, { core }) };
}

function mockHttp(body: BodyInit, headers: Record<string, string> = {}) {
  const fetch = vi.fn(async () => new Response(body, { headers }));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

const longText = ["head", "a".repeat(36_000), "MIDDLE_SENTINEL", "b".repeat(36_000), "tail"].join("\n");
const largeText = ["first line", "background\n".repeat(48_000), "MATCH_ONCE", "更多内容\n".repeat(40_000), "last line"].join("\n");

describe("complete first fetch", () => {
  it.each(["web.fetch", "http.fetch"])("passes a normal %s page to the model without losing its middle", (name) => {
    expect(formatToolContext({ name, args: { url } }, { ok: true, output: longText }) === longText).toBe(true);
  });

  it("reads through a large compressed document before deciding whether its text fits", async () => {
    const html = `<script>${"const data = 42;".repeat(100_000)}</script><main><h1>After the bundle</h1><p>完整 🐈</p></main>`;
    const source = page([gzipSync(html)], { "content-encoding": "gzip" });
    const result = await source.fetch();
    expect(result.ok).toBe(true);
    expect(result.truncated).toBe(false);
    expect(result.output).toContain("# After the bundle\n完整 🐈");
    expect(result.outputPath).toBeUndefined();
    expect(source.httpsRequest).toHaveBeenCalledTimes(1);
    expect(await readdir(dir)).toEqual([]);
  });

  it("keeps sibling articles, repeated rows, relative links beyond 80, and code indentation", async () => {
    const links = Array.from({ length: 100 }, (_, i) => `<a href="p${i}">Page ${i}</a>`).join(" ");
    const html = `<head><base href="/guide/"></head><article>first ${"a".repeat(300)}</article><article>second ${"b".repeat(300)}</article><p>same</p><p>same</p><pre>  line 1\n    line 2</pre>${links}`;
    const result = await page([Buffer.from(html)]).fetch();
    expect(result.output.includes("first a")).toBe(true);
    expect(result.output).toContain("second b");
    expect(result.output).toContain("same\nsame");
    expect(result.output).toContain("  line 1\n    line 2");
    expect(result.output).toContain("https://example.test/guide/p99");
  });
});

describe("oversized fetch delivery", () => {
  it.each(["web.fetch", "http.fetch"])("makes oversized %s output searchable without a second request", async (name) => {
    const source = page([Buffer.from(largeText)], { "content-type": "text/plain" });
    const request = mockHttp(largeText);
    const result = name === "web.fetch" ? await source.fetch() : await httpFetch(url);
    expect(result.ok).toBe(true);
    expect(result.outputPath).toBeTruthy();
    expect(result.truncated).toBe(false);
    expect(result.stats?.bytesRead).toBe(Buffer.byteLength(largeText));
    expect(result.output.length).toBeLessThan(10_000);
    const context = formatToolContext({ name, args: { url } }, result);
    expect(context).toContain(result.outputPath);
    expect(context).toContain("fs.read");
    expect(context).not.toMatch(/raise maxBytes|not persisted|head\/tail shown/);
    const file = result.outputPath!;
    const saved = await readFile(file, "utf8");
    expect(saved.endsWith(largeText)).toBe(true);
    if (name === "http.fetch") expect(saved.slice(0, 1024)).toContain(createHash("sha256").update(largeText).digest("hex"));
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o077).toBe(0);
    const match = await fsRead(file, { pattern: "MATCH_ONCE", context: 0 });
    expect(match.output).toContain("MATCH_ONCE");
    expect(name === "web.fetch" ? source.httpsRequest : request).toHaveBeenCalledTimes(1);
    expect(await readdir(dir)).toHaveLength(1);
  });

  it.each(["web.fetch", "http.fetch"])("honors head/tail selection across a large %s capture", async (name) => {
    const args = { responsePart: "body", topLines: 1, bottomLines: 1 } as const;
    mockHttp(largeText);
    const source = page([Buffer.from(largeText)], { "content-type": "text/plain" });
    const result = name === "web.fetch" ? await source.fetch(args) : await httpFetch(url, args);
    expect(result.output).toBe(`first line\n... (${largeText.split("\n").length - 2} lines omitted)\nlast line`);
    expect(result.truncated).toBe(true);
  });
});

describe("fetch boundaries", () => {
  it("spools the rendered HTML, not its hidden source, even when text straddles decoder chunks", async () => {
    const html = `<main><script>private_script</script>${"<p>猫 &amp; 🐈</p>".repeat(25_000)}<p>END_OF_DOC</p></main>`;
    const source = page([Buffer.from(html)]);
    const result = await source.fetch({ responsePart: "body" });
    expect(result.outputPath).toBeTruthy();
    const saved = await readFile(result.outputPath!, "utf8");
    expect(saved === "猫 & 🐈\n".repeat(25_000) + "END_OF_DOC").toBe(true);
  });

  it("preserves the complete HTTP error body without making a failed web request look successful", async () => {
    const source = page([Buffer.from(longText)], { "content-type": "text/plain" }, 404);
    const result = await source.fetch();
    expect(result.ok).toBe(false);
    expect(result.truncated).toBe(false);
    expect(result.output).toContain("Status: 404");
    expect(result.output.endsWith(longText)).toBe(true);
  });

  it("respects a small optional decoded limit for compressed pages", async () => {
    const source = page([gzipSync(largeText)], { "content-type": "text/plain", "content-encoding": "gzip" });
    const result = await source.fetch({ maxBytes: 10, responsePart: "body" });
    expect(result.truncated).toBe(true);
    expect(result.output).toContain("first line");
    expect(result.output).not.toContain("background");
    expect(result.stats?.bytesRead).toBe(10);
    expect(await readdir(dir)).toEqual([]);
  });

  it("keeps split legacy charset declarations, entities and base URLs", async () => {
    const source = page([Buffer.from("<meta char"), Buffer.from('set=windows-1252><p>caf\xe9 &amp; cr\xe8me</p>', "latin1")]);
    const result = await source.fetch({ responsePart: "body" });
    expect(result.output).toBe("café & crème");
  });

  it("applies strict UTF-8 budgets without altering an already fitting header and body", async () => {
    mockHttp("😺😺😺");
    const small = await httpFetch(url, { responsePart: "body", maxOutputBytes: 7 });
    expect(small.output).toBe("😺");
    const full = await httpFetch(url, { maxOutputBytes: 2048 });
    expect(full.truncated).toBe(false);
    expect(full.output).toContain("bodySha256=");
    expect(full.output.endsWith("😺😺😺")).toBe(true);
  });
});

describe("fetch file lifecycle", () => {
  it("removes incomplete files when a stream fails after spill", async () => {
    async function* failing() {
      for (let i = 0; i < 10; i++) yield Buffer.alloc(32_768, 97);
      throw new Error("connection interrupted");
    }
    const result = await page(failing(), { "content-type": "text/plain" }).fetch();
    expect(result.ok).toBe(false);
    expect(result.output).toContain("connection interrupted");
    expect(result.outputPath).toBeUndefined();
    expect(await readdir(dir)).toEqual([]);
  });

  it("does not invent an artifact when the filesystem cannot store one", async () => {
    const { writeFile } = await import("node:fs/promises");
    const blocked = join(dir, "file");
    await writeFile(blocked, "keep");
    vi.stubEnv("CLAI_ARTIFACT_DIR", blocked);
    mockHttp(largeText);
    const result = await httpFetch(url);
    expect(result.truncated).toBe(true);
    expect(result.outputPath).toBeUndefined();
    expect(result.output).toContain("could not save");
    expect(result.output).toContain("last line");
    expect(await readFile(blocked, "utf8")).toBe("keep");
  });

  it("does not create files in private mode", async () => {
    const { updateConfig } = await import("../../src/store/config.js");
    updateConfig({ privateMode: true });
    try {
      mockHttp(largeText);
      const result = await httpFetch(url);
      expect(result.outputPath).toBeUndefined();
      expect(result.output).toContain("private mode");
      const tail = await httpFetch(url, { bottomLines: 1 });
      expect(tail.output).toContain("last line");
      expect(await readdir(dir)).toEqual([]);
    } finally {
      updateConfig({ privateMode: false });
    }
  });
});

describe("stream lifecycle and fidelity", () => {
  it("keeps parallel fetches distinct and faithfully stores minified single-line bodies", async () => {
    const values = ["alpha", "beta", "gamma"].map(label => JSON.stringify({ data: "z".repeat(300_000), label }));
    const pages = await Promise.all(values.map(value =>
      page([Buffer.from(value)], { "content-type": "application/json" }).fetch({ responsePart: "body" }),
    ));
    expect(new Set(pages.map(p => p.outputPath)).size).toBe(3);
    for (const [index, result] of pages.entries()) {
      expect(result.output).toContain("1 line)");
      expect((await readFile(result.outputPath!, "utf8")) === values[index]).toBe(true);
    }
  });

  it("gives an honest static-page diagnostic for a script-only body", async () => {
    const html = '<title>Catalog</title><div id="app"></div><script>window.neverEvaluateThis()</script>';
    const result = await page([Buffer.from(html)]).fetch();
    expect(result.output).toContain("# Catalog");
    expect(result.output).toContain("may require JavaScript");
    expect(result.output).not.toContain("neverEvaluateThis");
  });

  it("skips even binary bodies when only web response headers are requested", async () => {
    const source = page([Buffer.from("not read")], { "content-type": "application/pdf" });
    const result = await source.fetch({ responsePart: "headers" });
    expect(result.ok).toBe(true);
    expect(result.output).toContain("application/pdf");
    expect(result.output).not.toContain("not read");
    expect(result.stats?.bytesRead).toBe(0);
  });
});

describe("stream completion and cancellation", () => {
  it("stops reading after an intentional HTTP byte limit and hashes only that prefix", async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream({ pull: controller => controller.enqueue(Buffer.from("abcde")), cancel });
    mockHttp(stream);
    const result = await httpFetch(url, { maxBytes: 3 });
    expect(result.output).toContain(createHash("sha256").update("abc").digest("hex"));
    expect(result.output).toContain("truncated@3");
    expect(result.output.endsWith("abc")).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("releases the HTTP body reader and provisional files on caller cancellation", async () => {
    const ac = new AbortController();
    let pulls = 0;
    const cancel = vi.fn();
    const stream = new ReadableStream({
      pull(controller) {
        if (++pulls === 12) ac.abort();
        else controller.enqueue(Buffer.alloc(32_768, 97));
      },
      cancel,
    });
    mockHttp(stream);
    const result = await httpFetch(url, { signal: ac.signal });
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(130);
    expect(stream.locked).toBe(false);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(await readdir(dir)).toEqual([]);
  });

  it("makes even the last article in a long series of HTML chunks available", async () => {
    function* chapters() {
      for (let i = 0; i < 9_000; i++) yield Buffer.from(`<article><h2>Chapter ${i}</h2><p>Node &amp; Bun</p></article>`);
    }
    const result = await page(chapters()).fetch({ responsePart: "body", bottomLines: 2 });
    expect(result.output).toBe("... (17998 lines omitted)\n## Chapter 8999\nNode & Bun");
    expect(await readdir(dir)).toEqual([]);
  });
});
