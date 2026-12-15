import type { ToolResult } from "../../types.js";
import type { OutputSelection, ResponsePart } from "../output-selection.js";
import { captureBody } from "../web/body-stream.js";
import { presentFetch } from "../web/fetch-output.js";
import { FETCH_INLINE_BYTES } from "../web/fetch-text.js";
import { MAX_MAX_BYTES, type ResponseMode } from "../web/types.js";
import { formatHttpEvidence } from "./evidence-format.js";
import { requestHttp, type HttpResponse, type HttpTransportOptions } from "./request.js";
import { clampTimeoutMs } from "./retry-policy.js";

export { isLoopbackScopeTarget as isLoopbackHost } from "../../store/scope-targets.js";
export { loopbackUrlCandidates } from "./request.js";
export { isTlsCertNameError } from "./retry-policy.js";

const ALLOWED_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

interface FetchOptions extends OutputSelection, HttpTransportOptions {
  maxBytes?: number | undefined;
  fetchInlineBytes?: number | undefined;
  responseMode?: ResponseMode | undefined;
  responsePart?: ResponsePart | undefined;
}

async function* responseBytes(exchange: HttpResponse, skip: boolean): AsyncGenerator<Uint8Array> {
  const reader = exchange.response.body?.getReader();
  if (!reader) return;
  const cancel = () => reader.cancel().catch(() => undefined);
  exchange.signal.addEventListener("abort", cancel, { once: true });
  try {
    if (skip) return;
    for (;;) {
      exchange.signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    exchange.signal.removeEventListener("abort", cancel);
    await cancel();
    reader.releaseLock();
  }
}

async function readEvidence(url: string, method: string, exchange: HttpResponse, options: FetchOptions, startedAt: number) {
  const { response, signal } = exchange;
  const contentType = response.headers.get("content-type") ?? "";
  const part = options.responsePart ?? "full";
  const skip = part === "headers" || exchange.finalMethod === "HEAD";
  const inlineBytes = options.fetchInlineBytes ?? FETCH_INLINE_BYTES;
  const capture = await captureBody(responseBytes(exchange, skip), {
    url: response.url || exchange.usedUrl,
    mode: options.responseMode ?? "raw",
    maxBytes: options.maxBytes ?? MAX_MAX_BYTES,
    contentType, inlineBytes, signal,
  });
  const prefix = formatHttpEvidence(url, method, exchange, capture, options, part);
  if (!skip && capture.binary) {
    capture.body = `[Binary content (${contentType}) — textual rendering suppressed; use bodySha256 and headers as evidence]`;
  }
  return presentFetch(capture, options, {
    ok: true, prefix, signal, inlineBytes,
    bytesReceived: capture.bytesReceived,
    truncated: capture.truncated,
    elapsedMs: Date.now() - startedAt,
  });
}

function bodyReadFailure(error: unknown, options: FetchOptions): ToolResult {
  const timedOut = error instanceof Error && error.name === "AbortError" && !options.signal?.aborted;
  if (timedOut) return { ok: false, output: `Request timed out after ${clampTimeoutMs(options.timeoutMs)}ms while reading response body`, exitCode: 124 };
  const detail = error instanceof Error ? error.message : String(error);
  return { ok: false, output: `Response body read failed: ${detail}`, exitCode: options.signal?.aborted ? 130 : 1 };
}

function requestTarget(url: string, method: string, limit: number): URL | string {
  const target = URL.parse(url);
  if (!target) return `Invalid URL: ${url}`;
  const { protocol } = target;
  if (protocol !== "http:" && protocol !== "https:") return `Refusing non-http(s) scheme: ${protocol}`;
  if (!ALLOWED_METHODS.has(method)) return `Unsupported HTTP method: ${method}`;
  if (!Number.isInteger(limit) || limit < 0 || limit > MAX_MAX_BYTES) return `maxBytes must be an integer in [0, ${MAX_MAX_BYTES}]`;
  return target;
}

export async function httpFetch(url: string, options: FetchOptions = {}): Promise<ToolResult> {
  const startedAt = Date.now();
  const method = (options.method ?? "GET").toUpperCase();
  const target = requestTarget(url, method, options.maxBytes ?? MAX_MAX_BYTES);
  if (typeof target === "string") return { ok: false, output: target, exitCode: 1 };
  const exchange = await requestHttp(url, target, method, options);
  if ("error" in exchange) return { ok: false, output: exchange.error, exitCode: 1 };
  try {
    return await readEvidence(url, method, exchange, options, startedAt);
  } catch (cause) {
    return bodyReadFailure(cause, options);
  } finally {
    await exchange.cleanup();
  }
}
