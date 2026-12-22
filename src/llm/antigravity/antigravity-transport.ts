import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";
import {
  createBrotliDecompress,
  createGunzip,
  createInflate,
} from "node:zlib";

const nativeFetch: typeof fetch = globalThis.fetch;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

function headerEntries(raw: HeadersInit | undefined): Array<[string, string]> {
  if (!raw) return [];
  if (raw instanceof Headers) return [...raw.entries()];
  if (Array.isArray(raw)) return raw.map(([name, value]) => [name, String(value)]);
  return Object.entries(raw)
    .filter(([, value]) => value !== undefined)
    .map(([name, value]) => [name, String(value)]);
}

function withAcceptEncoding(entries: Array<[string, string]>): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of entries) headers[name] = value;
  if (!Object.keys(headers).some((name) => name.toLowerCase() === "accept-encoding")) {
    headers["Accept-Encoding"] = "gzip";
  }
  return headers;
}

function dropHeaders(headers: Record<string, string>, names: readonly string[]): Record<string, string> {
  const dropped = new Set(names);
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => !dropped.has(name.toLowerCase())),
  );
}

interface RawResponse {
  readonly res: http.IncomingMessage;
  readonly req: http.ClientRequest;
}

function send(
  url: URL,
  method: string,
  headers: Record<string, string>,
  body: Buffer | undefined,
  signal: AbortSignal,
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortReason(signal));
      return;
    }
    const transport = url.protocol === "https:" ? https : http;
    const req = transport.request(url, { method, headers }, (res) => {
      resolve({ res, req });
    });
    req.removeHeader("connection");
    const onAbort = (): void => {
      const reason = abortReason(signal);
      req.destroy(reason instanceof Error ? reason : new Error(String(reason)));
      reject(reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    req.on("error", (error) => {
      reject(error);
    });
    req.on("close", () => {
      signal.removeEventListener("abort", onAbort);
    });
    req.end(body);
  });
}

function decodeBody(res: http.IncomingMessage, method: string): Readable | undefined {
  const status = res.statusCode ?? 0;
  if (method === "HEAD" || status === 204 || status === 205 || status === 304) {
    res.resume();
    return undefined;
  }
  const encoding = String(res.headers["content-encoding"] ?? "").trim().toLowerCase();
  if (!encoding || encoding === "identity") return res;
  const decoder =
    encoding === "gzip" || encoding === "x-gzip"
      ? createGunzip()
      : encoding === "deflate"
        ? createInflate()
        : encoding === "br"
          ? createBrotliDecompress()
          : undefined;
  if (!decoder) return res;
  res.pipe(decoder);
  res.on("error", (error) => decoder.destroy(error));
  return decoder;
}

function toHeaders(res: http.IncomingMessage, decompressed: boolean): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(res.headers)) {
    if (value === undefined) continue;
    if (decompressed && (name === "content-encoding" || name === "content-length")) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else {
      headers.set(name, value);
    }
  }
  return headers;
}

function toResponse(res: http.IncomingMessage, method: string): Response {
  const stream = decodeBody(res, method);
  const decompressed = stream !== undefined && stream !== res;
  const body = stream
    ? (Readable.toWeb(stream) as ReadableStream<Uint8Array>)
    : null;
  const status = res.statusCode ?? 502;
  return new Response(body, {
    status,
    statusText: res.statusMessage ?? "",
    headers: toHeaders(res, decompressed),
  });
}

function redirectRequest(
  status: number,
  method: string,
  headers: Record<string, string>,
  body: Buffer | undefined,
): {
  method: string;
  headers: Record<string, string>;
  body: Buffer | undefined;
} {
  if (status === 303 || ((status === 301 || status === 302) && method !== "GET" && method !== "HEAD")) {
    return {
      method: "GET",
      headers: dropHeaders(headers, ["content-type", "content-length", "content-encoding"]),
      body: undefined,
    };
  }
  return { method, headers, body };
}

export async function goFetch(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  const request = new Request(input, init);
  const signal = init?.signal ?? request.signal;
  let url = new URL(request.url);
  let method = request.method;
  let headers = withAcceptEncoding(
    init?.headers !== undefined
      ? headerEntries(init.headers)
      : [...request.headers.entries()],
  );
  let body: Buffer | undefined =
    method === "GET" || method === "HEAD"
      ? undefined
      : Buffer.from(await request.arrayBuffer());
  const redirect = request.redirect;

  for (let hops = 0; ; hops += 1) {
    if (signal.aborted) throw abortReason(signal);
    const { res } = await send(url, method, headers, body, signal);
    const status = res.statusCode ?? 0;
    const location = res.headers.location;
    if (redirect === "manual" || !location || !REDIRECT_STATUSES.has(status)) {
      return toResponse(res, method);
    }
    res.resume();
    if (redirect === "error") {
      throw new TypeError(`fetch failed: unexpected redirect (${status})`);
    }
    if (hops >= MAX_REDIRECTS) {
      throw new TypeError("fetch failed: too many redirects");
    }
    const nextUrl = new URL(location, url);
    const next = redirectRequest(status, method, headers, body);
    method = next.method;
    headers = nextUrl.origin === url.origin
      ? next.headers
      : dropHeaders(next.headers, ["authorization"]);
    body = next.body;
    url = nextUrl;
  }
}

export function antigravityFetch(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  if (globalThis.fetch !== nativeFetch) return globalThis.fetch(input, init);
  return goFetch(input, init);
}
