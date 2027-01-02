import { Capture } from "./capture.js";
import { decodeContentEncoding } from "./content-encoding.js";
import { captureBody, type CapturedBody } from "./body-stream.js";
import { binaryNotice, binarySavingProblem } from "./binary-artifact.js";
import type { FetchText } from "./fetch-text.js";
import { addAbortSignal, PassThrough, type Readable } from "node:stream";
import type { ResponseMode, ResponsePart, WebFetchError } from "./types.js";
import { Buffer } from "node:buffer";
import type { LookupAddress, LookupOptions } from "node:dns";
import { lookup as defaultDnsLookup } from "node:dns/promises";
import type { ClientRequest, IncomingHttpHeaders, IncomingMessage, RequestOptions } from "node:http";
import type { Socket } from "node:net";
import type { TLSSocket } from "node:tls";
import type { EngagementScope } from "../../store/scope.js";

export type DnsLookupFn = typeof defaultDnsLookup;

export type HttpRequestFn = (
  url: string | URL,
  options: RequestOptions,
  callback?: (res: IncomingMessage) => void,
) => ClientRequest;

export type HttpsRequestFn = HttpRequestFn;

const BINARY_CONTENT_TYPE_PATTERNS: readonly RegExp[] = [
  /^image\//i,
  /^application\/octet-stream/i,
  /^application\/pdf/i,
  /^video\//i,
];

const DEFAULT_USER_AGENT = "clai-web-fetch/1.0";

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([
  301, 302, 303, 307, 308,
]);

export interface NormalisedArgs {
  url: string;
  maxBytes: number;
  timeoutMs: number;
  includeHeaders: boolean;
  includeTls: boolean;
  includeTiming: boolean;
  includeRedirectChain: boolean;
  responseMode: ResponseMode;
  responsePart: ResponsePart;
  redactSensitive: boolean;
}

export interface RequestLoopContext {
  args: NormalisedArgs;
  inlineBytes: number;
  capture: Capture;
  controller: AbortController;
  now: () => number;
  t0: number;
  httpsRequestFn: HttpsRequestFn;
  httpRequestFn: HttpRequestFn;
  dnsLookupFn: DnsLookupFn;
  scope?: EngagementScope | undefined;
}

interface IssueHopArgs {
  ctx: RequestLoopContext;
  currentUrl: string;
  parsed: URL;
  resolvedIp: string;
  resolvedFamily: 4 | 6;
}

export interface TerminalResponse extends FetchText {
  kind: "terminal";
  status: number;
  contentType: string | undefined;
  bytesReceived: number;
  truncated: boolean;
  truncatedAt?: number;
  binaryPath?: string | undefined;
}

type HopOutcome = TerminalResponse
  | { kind: "redirect"; status: number; location: string }
  | { kind: "error"; error: WebFetchError };

function observeSocket(req: ClientRequest, input: IssueHopArgs, dnsEndedAt: number): void {
  const { ctx, parsed } = input;
  req.once("socket", (socket: Socket) => {
    let connectedAt: number | undefined;
    socket.once("connect", () => {
      connectedAt = ctx.now();
      ctx.capture.markTcpConnected(connectedAt - dnsEndedAt);
    });
    if (parsed.protocol !== "https:") return;
    socket.once("secureConnect", () => {
      if (connectedAt !== undefined) ctx.capture.markTlsHandshaked(ctx.now() - connectedAt, socket as TLSSocket);
    });
  });
}

function requestPage(input: IssueHopArgs): Promise<IncomingMessage> {
  const { ctx, parsed, resolvedIp, resolvedFamily } = input;
  const request = parsed.protocol === "https:" ? ctx.httpsRequestFn : ctx.httpRequestFn;
  const dnsEndedAt = ctx.now();
  const req = request(parsed, {
    method: "GET",
    signal: ctx.controller.signal,
    headers: {
      "user-agent": DEFAULT_USER_AGENT,
      accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8",
      "accept-encoding": "identity",
      host: parsed.host,
    },
    lookup: pinnedLookup(resolvedIp, resolvedFamily),
  });
  observeSocket(req, input, dnsEndedAt);
  const sent = ctx.now();
  return new Promise((resolve, reject) => {
    req.once("error", reject);
    req.once("response", (res: IncomingMessage) => {
      ctx.capture.markResponse(res.statusCode ?? 0, res.headers, ctx.now() - sent);
      for (const cookie of collectSetCookieValues(res.headers)) ctx.capture.addSetCookieHeader(cookie);
      resolve(res);
    });
    req.end();
  });
}

function responseStream(res: IncomingMessage): Readable {
  if (typeof res[Symbol.asyncIterator] === "function") return res;
  const stream = new PassThrough();
  res.on("data", (chunk: Buffer) => {
    if (!stream.write(chunk)) res.pause?.();
  });
  stream.on("drain", () => res.resume());
  res.once("end", () => stream.end());
  res.once("error", (error) => stream.destroy(error));
  stream.once("close", () => res.destroy());
  return stream;
}

function binaryResponse(input: IssueHopArgs, status: number, type: string | undefined, problem?: string): HopOutcome {
  const reason = problem ? ` (${problem})` : "";
  return {
    kind: "error",
    error: { kind: "binary-content", message: `Refusing binary content type: ${type || "unknown"}${reason}`, url: input.currentUrl, status },
  };
}

function headerSaysBinary(contentType: string | undefined): boolean {
  return Boolean(contentType && BINARY_CONTENT_TYPE_PATTERNS.some((re) => re.test(contentType)));
}

async function receivePage(input: IssueHopArgs, res: IncomingMessage): Promise<HopOutcome> {
  const { ctx } = input;
  const status = res.statusCode ?? 0;
  const location = headerString(res.headers.location);
  if (location && REDIRECT_STATUSES.has(status)) {
    res.destroy();
    return { kind: "redirect", status, location };
  }
  const contentType = headerString(res.headers["content-type"]);
  if (ctx.args.responsePart === "headers" || status === 204 || status === 304) {
    res.destroy();
    return { kind: "terminal", status, contentType, body: "", bytesReceived: 0, truncated: false };
  }
  const binary = headerSaysBinary(contentType);
  const unsavable = binary ? binarySavingProblem() : undefined;
  if (unsavable) {
    res.destroy();
    return binaryResponse(input, status, contentType, unsavable);
  }
  return readPage(input, res, { status, contentType, binary });
}

interface PageHead {
  status: number;
  contentType?: string | undefined;
  binary: boolean;
}

function savedBinary(input: IssueHopArgs, head: PageHead, capture: CapturedBody): HopOutcome {
  const path = capture.binaryArtifact?.path;
  if (!path) return binaryResponse(input, head.status, head.contentType, capture.binaryArtifact?.problem);
  const { bytesReceived, truncated } = capture;
  const contentType = head.contentType || "unknown";
  return {
    kind: "terminal", status: head.status, contentType: head.contentType, bytesReceived, truncated, binaryPath: path,
    body: binaryNotice({ contentType, path, bytes: bytesReceived, sha256: capture.sha256, truncated }),
    ...(truncated ? { truncatedAt: bytesReceived } : {}),
  };
}

async function readPage(input: IssueHopArgs, res: IncomingMessage, head: PageHead): Promise<HopOutcome> {
  const { ctx, currentUrl } = input;
  const stream = addAbortSignal(ctx.controller.signal, responseStream(res));
  const source = decodeContentEncoding(stream, headerString(res.headers["content-encoding"]));
  const capture = await captureBody(source, {
    url: currentUrl,
    contentType: head.contentType ?? "",
    binary: head.binary,
    mode: ctx.args.responseMode,
    maxBytes: ctx.args.maxBytes,
    inlineBytes: ctx.inlineBytes,
    signal: ctx.controller.signal,
  });
  if (capture.binary) return savedBinary(input, head, capture);
  const { body, overflow, bytesReceived, truncated } = capture;
  return {
    kind: "terminal", status: head.status, contentType: head.contentType, body, overflow, bytesReceived, truncated,
    ...(truncated ? { truncatedAt: bytesReceived } : {}),
  };
}

export async function issueHop(input: IssueHopArgs): Promise<HopOutcome> {
  const { ctx, currentUrl } = input;
  let response: IncomingMessage | undefined;
  try {
    response = await requestPage(input);
    return await receivePage(input, response);
  } catch (error) {
    response?.destroy();
    const failure = ctx.controller.signal.aborted
      ? timeoutError(currentUrl, ctx.t0, ctx.now)
      : networkError(currentUrl, error);
    return { kind: "error", error: failure };
  }
}
/**
 * Build a Node `lookup` callback that synchronously resolves to
 * `resolvedIp` so the socket connects to the IP the SSRF guard already
 * classified.
 *
 * The callback must honor the `all` option. Node's `http`/`https` agents
 * call `lookup` with `all: false` and expect the one-result form
 * `(err, address, family)`. Bun's agent instead calls `lookup` with
 * `{ all: true }` and expects the array form `(err, [{ address, family }])`;
 * it then runs `results.sort((a, b) => b.family - a.family)` on whatever is
 * passed back. Returning a bare string there throws
 * "results.sort is not a function" and breaks every fetch under the
 * Bun-compiled binary, so we branch on the requested form. The `options`
 * argument may also be the callback itself when Node invokes the
 * `lookup(hostname, callback)` overload.
 */
function pinnedLookup(resolvedIp: string, family: 4 | 6) {
  return function lookup(
    _hostname: string,
    options: LookupOptions,
    callback: (
      err: NodeJS.ErrnoException | null,
      address: string | LookupAddress[],
      family?: number,
    ) => void,
  ): void {
    const wantsAll =
      typeof options === "object" && options !== null && options.all === true;

    if (wantsAll) {
      callback(null, [{ address: resolvedIp, family }]);
    } else {
      callback(null, resolvedIp, family);
    }
  };
}

function collectSetCookieValues(headers: IncomingHttpHeaders): string[] {
  const value = headers["set-cookie"];
  if (Array.isArray(value)) return value.filter((v) => typeof v === "string");
  if (typeof value === "string") return [value];
  return [];
}

function headerString(value: string | string[] | undefined): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.join(", ");
  return undefined;
}

export function timeoutError(
  lastUrl: string,
  t0: number,
  now: () => number,
): WebFetchError {
  const elapsedMs = Math.max(0, now() - t0);
  return {
    kind: "timeout",
    message: `web.fetch: timeout after ${Math.round(elapsedMs / 1000)}s (last url=${lastUrl}, elapsed=${elapsedMs}ms)`,
    url: lastUrl,
  };
}

export function networkError(
  lastUrl: string,
  err: unknown,
  prefix?: string,
): WebFetchError {
  const detail = err instanceof Error ? err.message : String(err);
  const head = typeof prefix === "string" && prefix.length > 0
    ? `${prefix}: `
    : "";
  return {
    kind: "network",
    message: `web.fetch: ${head}${detail} (url=${lastUrl})`,
    url: lastUrl,
  };
}
