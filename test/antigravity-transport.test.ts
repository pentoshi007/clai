import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { antigravityFetch } from "../src/llm/antigravity/antigravity-transport.js";

const servers: Server[] = [];

async function listen(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void,
): Promise<string> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => handler(req, res, Buffer.concat(chunks).toString("utf8")));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

afterEach(async () => {
  vi.unstubAllGlobals();
  for (const server of servers.splice(0)) {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe("antigravity Go-style transport", () => {
  it("sends only the headers agy sends, with Go casing and gzip negotiation", async () => {
    let received: { rawHeaders: string[]; bodyLength: number } | undefined;
    const base = await listen((req, res, body) => {
      received = { rawHeaders: req.rawHeaders, bodyLength: Buffer.byteLength(body) };
      res.setHeader("content-type", "application/json");
      res.end("{}");
    });
    const response = await antigravityFetch(`${base}/v1internal:loadCodeAssist`, {
      method: "POST",
      headers: {
        "User-Agent": "antigravity/cli/1.6.2 (aidev_client; os_type=linux; arch=arm64; cl=1050352594; auth_method=consumer)",
        "Content-Type": "application/json",
        Authorization: "Bearer ya29.fixture",
        "Content-Encoding": "gzip",
      },
      body: new Uint8Array(gzipSync('{"metadata":{"ideType":"ANTIGRAVITY"}}')),
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("{}");
    expect(received!.bodyLength).toBeGreaterThan(0);
    const names = received!.rawHeaders.filter((_value, index) => index % 2 === 0);
    expect(names).toEqual([
      "User-Agent",
      "Content-Type",
      "Authorization",
      "Content-Encoding",
      "Accept-Encoding",
      "Host",
      "Content-Length",
    ]);
    const headers = new Map<string, string>();
    for (let index = 0; index < received!.rawHeaders.length; index += 2) {
      headers.set(received!.rawHeaders[index]!, received!.rawHeaders[index + 1]!);
    }
    expect(headers.get("Accept-Encoding")).toBe("gzip");
    expect(headers.get("User-Agent")).toBe(
      "antigravity/cli/1.6.2 (aidev_client; os_type=linux; arch=arm64; cl=1050352594; auth_method=consumer)",
    );
    expect(headers.has("accept")).toBe(false);
    expect(headers.has("accept-language")).toBe(false);
    expect(headers.has("sec-fetch-mode")).toBe(false);
  });

  it("decodes gzip JSON responses and keeps status and headers", async () => {
    const base = await listen((_req, res) => {
      const body = Buffer.from(JSON.stringify({ currentTier: { name: "Antigravity" } }));
      res.writeHead(200, {
        "content-type": "application/json; charset=UTF-8",
        "content-encoding": "gzip",
        "x-fixture": "kept",
      });
      res.end(gzipSync(body));
    });
    const response = await antigravityFetch(`${base}/v1internal:loadCodeAssist`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-fixture")).toBe("kept");
    expect(response.headers.get("content-encoding")).toBeNull();
    expect(await response.json()).toEqual({ currentTier: { name: "Antigravity" } });
  });

  it("streams gzip SSE frames incrementally", async () => {
    const base = await listen((_req, res) => {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "content-encoding": "gzip",
      });
      const stream = gzipSync(
        Buffer.from(
          'data: {"response":{"candidates":[{"content":{"parts":[{"text":"he"}]}}]}}\n\n' +
            'data: {"response":{"candidates":[{"content":{"parts":[{"text":"llo"}]}}]}}\n\n',
        ),
      );
      res.end(stream);
    });
    const response = await antigravityFetch(`${base}/v1internal:streamGenerateContent?alt=sse`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('"text":"llo"');
  });

  it("propagates non-2xx status and error payloads", async () => {
    const base = await listen((_req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: 401, message: "UNAUTHENTICATED" } }));
    });
    const response = await antigravityFetch(`${base}/v1internal:loadCodeAssist`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      error: { code: 401, message: "UNAUTHENTICATED" },
    });
  });

  it("aborts an in-flight request through the signal", async () => {
    const base = await listen(() => {
      void 0;
    });
    const controller = new AbortController();
    const pending = antigravityFetch(`${base}/v1internal:loadCodeAssist`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      signal: controller.signal,
    });
    controller.abort(new Error("fixture abort"));
    await expect(pending).rejects.toThrow("fixture abort");
  });

  it("follows redirects and drops authorization across origins", async () => {
    const seen: Array<{ url: string; authorization: string | undefined }> = [];
    const target = await listen((req, res) => {
      seen.push({ url: req.url ?? "", authorization: req.headers.authorization });
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    });
    const origin = await listen((_req, res) => {
      res.writeHead(307, { location: `${target}/redirected` });
      res.end();
    });
    const response = await antigravityFetch(`${origin}/start`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer ya29.fixture",
      },
      body: "{}",
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(seen).toEqual([{ url: "/redirected", authorization: undefined }]);
  });

  it("delegates to a replaced global fetch implementation", async () => {
    const stub = vi.fn(async () => new Response('{"stubbed":true}', { status: 200 }));
    vi.stubGlobal("fetch", stub);
    const response = await antigravityFetch("https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(await response.json()).toEqual({ stubbed: true });
    expect(stub).toHaveBeenCalledOnce();
  });
});
