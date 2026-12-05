import { createHash } from "node:crypto";
import type { ToolResult } from "../../types.js";
import { selectOutput, type OutputSelection, type ResponsePart } from "../output-selection.js";
import { decodeTextBody } from "../web/decode.js";
import { formatHttpEvidence } from "./evidence-format.js";
import { requestHttp, type HttpTransportOptions } from "./request.js";
import { clampCaptureBytes, clampTimeoutMs, isBinaryContent, isBinaryContentType, isTextualContentType } from "./retry-policy.js";

export { isLoopbackScopeTarget as isLoopbackHost } from "../../store/scope-targets.js";
export { loopbackUrlCandidates } from "./request.js";
export { isTlsCertNameError } from "./retry-policy.js";

const ALLOWED_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

interface FetchOptions extends OutputSelection, HttpTransportOptions {
  maxBytes?: number | undefined;
  responseMode?: "readable" | "raw" | undefined;
  responsePart?: ResponsePart | undefined;
}

interface CapturedBody {
  bytes: Buffer;
  truncated: boolean;
}

async function captureBody(response: Response, limit: number, headersOnly: boolean): Promise<CapturedBody> {
  const reader = response.body?.getReader();
  if (!reader) return { bytes: Buffer.alloc(0), truncated: false };
  const chunks: Buffer[] = [];
  let remaining = limit;
  try {
    if (headersOnly) {
      await reader.cancel().catch(() => undefined);
      return { bytes: Buffer.alloc(0), truncated: false };
    }
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { bytes: Buffer.concat(chunks, limit - remaining), truncated: false };
      const captured = value.subarray(0, remaining);
      chunks.push(Buffer.from(captured));
      remaining -= captured.byteLength;
      if (captured.byteLength < value.byteLength) {
        await reader.cancel().catch(() => undefined);
        return { bytes: Buffer.concat(chunks, limit - remaining), truncated: true };
      }
    }
  } finally {
    reader.releaseLock();
  }
}

type Exchange = Exclude<Awaited<ReturnType<typeof requestHttp>>, { error: string }>;

function httpEvidence(url: string, method: string, exchange: Exchange, capture: CapturedBody, options: FetchOptions, limit: number): { evidence: string; linesRead: number } {
  const { response, usedUrl, finalMethod, attempts, redirectHops, lastNetworkError } = exchange;
  const { bytes, truncated } = capture;
  const contentType = response.headers.get("content-type") ?? "";
  const decoded = decodeTextBody(bytes, contentType);
  const evidence = formatHttpEvidence({
    requestedMethod: method,
    finalMethod,
    requestedUrl: url,
    usedUrl,
    finalUrl: response.url || usedUrl,
    status: response.status,
    statusText: response.statusText,
    attempts,
    bytesRead: bytes.length,
    bodySha256: createHash("sha256").update(bytes).digest("hex"),
    bodyCharset: decoded.charset,
    charsetSource: decoded.charsetSource,
    unsupportedCharset: decoded.unsupportedCharset,
    truncated,
    limit,
    contentType,
    headers: response.headers,
    body: decoded.text,
    isBinary: isBinaryContentType(contentType) || (!isTextualContentType(contentType) && isBinaryContent(bytes)),
    redirectHops,
    lastNetworkError,
    insecureTls: Boolean(options.insecureTls),
    forwardSensitiveHeaders: options.forwardSensitiveHeaders === true,
    responseMode: options.responseMode ?? "raw",
    responsePart: options.responsePart ?? "full",
  });
  return { evidence, linesRead: decoded.text.split("\n").length };
}

function bodyReadFailure(error: unknown, options: FetchOptions): ToolResult {
  const timedOut = error instanceof Error && error.name === "AbortError" && !options.signal?.aborted;
  if (timedOut) return { ok: false, output: `Request timed out after ${clampTimeoutMs(options.timeoutMs)}ms while reading response body`, exitCode: 124 };
  const detail = error instanceof Error ? error.message : String(error);
  return { ok: false, output: `Response body read failed: ${detail}`, exitCode: options.signal?.aborted ? 130 : 1 };
}

export async function httpFetch(url: string, options: FetchOptions = {}): Promise<ToolResult> {
  const startedAt = Date.now();
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return { ok: false, output: `Invalid URL: ${url}`, exitCode: 1 };
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    return { ok: false, output: `Refusing non-http(s) scheme: ${target.protocol}`, exitCode: 1 };
  }
  const method = (options.method ?? "GET").toUpperCase();
  if (!ALLOWED_METHODS.has(method)) return { ok: false, output: `Unsupported HTTP method: ${method}`, exitCode: 1 };

  const exchange = await requestHttp(url, target, method, options);
  if ("error" in exchange) return { ok: false, output: exchange.error, exitCode: 1 };
  const limit = clampCaptureBytes(options.maxBytes);
  try {
    const capture = await captureBody(exchange.response, limit, options.responsePart === "headers");
    const { evidence, linesRead } = httpEvidence(url, method, exchange, capture, options, limit);
    const output = selectOutput(evidence, options);
    return {
      ok: true,
      output,
      exitCode: 0,
      truncated: capture.truncated || output !== evidence,
      stats: { bytesRead: capture.bytes.length, bytesDropped: 0, linesRead, elapsedMs: Date.now() - startedAt },
    };
  } catch (error) {
    return bodyReadFailure(error, options);
  } finally {
    await exchange.cleanup();
  }
}
