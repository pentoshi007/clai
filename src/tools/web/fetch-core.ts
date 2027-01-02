
import { lookup as defaultDnsLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import type { EngagementScope } from "../../store/scope.js";

import { Capture } from "./capture.js";
import { DEFAULT_RESPONSE_MODE, type WebFetchArgs, type WebFetchErrorKind, type WebFetchOutcome } from "./types.js";
import { type DnsLookupFn, type HttpRequestFn, type HttpsRequestFn, networkError, runRequestLoop, timeoutError } from "./request-loop.js";
import type { RequestLoopContext } from "./issue-hop.js";
import { discardFetchFile, FETCH_INLINE_BYTES } from "./fetch-text.js";
import { validateArgs } from "./validate-args.js";
import { buildResponseOutcome, errorOutcome } from "./response-body.js";
export type { DnsLookupFn, HttpRequestFn, HttpsRequestFn } from "./request-loop.js";


export interface WebFetchCoreOptions {
  httpsRequest?: HttpsRequestFn;
  httpRequest?: HttpRequestFn;
  dnsLookup?: DnsLookupFn;
  now?: () => number;
  signal?: AbortSignal;
  scope?: EngagementScope | undefined;
  inlineBytes?: number;
}

export async function webFetchCore(
  args: WebFetchArgs,
  options: WebFetchCoreOptions = {},
): Promise<WebFetchOutcome> {
  const now = options.now ?? Date.now;
  const t0 = now();
  const validated = validateArgs(args);
  if (!validated.ok) {
    const url = typeof args.url === "string" ? args.url : "";
    const mode = args.responseMode === "raw" ? "raw" : DEFAULT_RESPONSE_MODE;
    return errorOutcome({ requestedUrl: url, finalUrl: url, mode, error: validated.error, now, t0 });
  }
  const a = validated.value;
  const url = new URL(a.url);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), a.timeoutMs);
  timeout.unref?.();
  const cancel = () => controller.abort();
  if (options.signal?.aborted) cancel();
  else options.signal?.addEventListener("abort", cancel, { once: true });
  try {
    return await fetchPage({
      args: a, controller, now, t0,
      capture: new Capture({ isHttps: url.protocol === "https:", finalHostname: url.hostname }),
      inlineBytes: options.inlineBytes ?? FETCH_INLINE_BYTES,
      httpsRequestFn: options.httpsRequest ?? https.request,
      httpRequestFn: options.httpRequest ?? http.request,
      dnsLookupFn: options.dnsLookup ?? defaultDnsLookup,
      scope: options.scope,
    });
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener("abort", cancel);
  }
}

async function fetchPage(ctx: RequestLoopContext): Promise<WebFetchOutcome> {
  const { args, capture, now, t0 } = ctx;
  const common = { ...args, requestedUrl: args.url, mode: args.responseMode, capture, now, t0 };
  let finalUrl = args.url;
  let path: string | undefined;
  try {
    const result = await runRequestLoop(ctx);
    finalUrl = result.lastUrl;
    if (!result.ok) return errorOutcome({ ...common, finalUrl, error: result.error });
    path = result.response.overflow?.path ?? result.response.binaryPath;
    ctx.controller.signal.throwIfAborted();
    return buildResponseOutcome({ args, capture, now, t0, lastUrl: finalUrl, ...result.response });
  } catch (err) {
    await discardFetchFile(path);
    const error = ctx.controller.signal.aborted ? timeoutError(finalUrl, t0, now) : networkError(finalUrl, err);
    return errorOutcome({ ...common, finalUrl, error });
  }
}

export type { WebFetchErrorKind };
