import { enforce as enforceBudget } from "./budget.js";
import { Capture } from "./capture.js";
import type { CapturedFields } from "./capture.js";
import { applyToCookies, applyToHeaders } from "./redact.js";
import { NormalisedArgs } from "./request-loop.js";
import { DEFAULT_INCLUDE_HEADERS, DEFAULT_INCLUDE_REDIRECT_CHAIN, DEFAULT_INCLUDE_TIMING, DEFAULT_MAX_BYTES, DEFAULT_REDACT_SENSITIVE, FETCH_TIMEOUT_MS, METADATA_BUDGET_BYTES } from "./types.js";
import type { CookieInfo, HeaderMap, RedirectChain, ResponseMode, TimingInfo, WebFetchError, WebFetchMetadata, WebFetchOutcome } from "./types.js";
import type { TerminalResponse } from "./issue-hop.js";
import { HTTP_ERROR_BODY_PREVIEW_BYTES, TRUNCATION_MARKER } from "./types.js";

interface ResponseInput extends TerminalResponse {
  args: NormalisedArgs;
  capture: Capture;
  lastUrl: string;
  now: () => number;
  t0: number;
}

function httpError(input: ResponseInput): WebFetchError {
  const { status, lastUrl: url } = input;
  const error: WebFetchError = { kind: "http-error", message: `${status} ${url}`, status, url };
  if (input.args.responsePart === "headers") return error;
  const bytes = Buffer.from(input.body.slice(0, HTTP_ERROR_BODY_PREVIEW_BYTES + 1));
  const clipped = input.truncated || input.overflow || bytes.length > HTTP_ERROR_BODY_PREVIEW_BYTES;
  const preview = new TextDecoder().decode(bytes.subarray(0, HTTP_ERROR_BODY_PREVIEW_BYTES), { stream: true });
  return { ...error, bodyPreview: clipped ? preview + TRUNCATION_MARKER : preview };
}

export function buildResponseOutcome(input: ResponseInput): WebFetchOutcome {
  const captured = input.capture.finalize(input.now() - input.t0);
  const failed = input.status >= 400 && input.status < 600;
  return {
    ok: !failed,
    ...(failed ? { error: httpError(input) } : {}),
    metadata: assembleMetadata({
      args: input.args,
      captured,
      requestedUrl: input.args.url,
      finalUrl: input.lastUrl,
      status: captured.status,
      contentType: input.contentType,
      bytesReceived: input.bytesReceived,
      truncated: input.truncated,
      ...(input.truncatedAt !== undefined ? { truncatedAt: input.truncatedAt } : {}),
    }),
    body: input.body,
    overflow: input.overflow,
    ...(input.binaryPath ? { binaryPath: input.binaryPath } : {}),
  };
}

interface ErrorOutcomeInput {
  requestedUrl: string;
  finalUrl: string;
  mode: ResponseMode;
  capture?: Capture | undefined;
  error: WebFetchError;
  now: () => number;
  t0: number;
  includeHeaders?: boolean | undefined;
  includeTls?: boolean | undefined;
  includeTiming?: boolean | undefined;
  includeRedirectChain?: boolean | undefined;
  redactSensitive?: boolean | undefined;
}

export function errorOutcome(input: ErrorOutcomeInput): WebFetchOutcome {
  const totalMs = input.now() - input.t0;
  const captured =
    input.capture !== undefined ? input.capture.finalize(totalMs) : undefined;

  const includeHeaders = input.includeHeaders ?? DEFAULT_INCLUDE_HEADERS;
  const includeTiming = input.includeTiming ?? DEFAULT_INCLUDE_TIMING;
  const includeRedirectChain =
    input.includeRedirectChain ?? DEFAULT_INCLUDE_REDIRECT_CHAIN;
  const includeTls = input.includeTls ?? false;
  const redactSensitive = input.redactSensitive ?? DEFAULT_REDACT_SENSITIVE;

  const args: NormalisedArgs = {
    url: input.requestedUrl,
    maxBytes: DEFAULT_MAX_BYTES,
    timeoutMs: FETCH_TIMEOUT_MS,
    includeHeaders,
    includeTls,
    includeTiming,
    includeRedirectChain,
    responseMode: input.mode,
    responsePart: "full",
    redactSensitive,
  };

  const metadata = captured
    ? assembleMetadata({
        args,
        captured,
        requestedUrl: input.requestedUrl,
        finalUrl: input.finalUrl,
        status: input.error.status ?? captured.status ?? 0,
        contentType: undefined,
        bytesReceived: 0,
        truncated: false,
      })
    : assembleEmptyMetadata({
        args,
        requestedUrl: input.requestedUrl,
        finalUrl: input.finalUrl,
        status: input.error.status ?? 0,
      });

  return {
    ok: false,
    metadata,
    body: "",
    error: input.error,
  };
}

/**
 * Build a {@link WebFetchMetadata} envelope from a {@link CapturedFields}
 * snapshot.
 *
 * Honors the `include*` flags from {@link NormalisedArgs}: setting a
 * flag to `false` strips the corresponding optional field from the
 * envelope (Requirements 2.15–2.18, 2.24). Sensitive headers / cookie
 * values are redacted by `applyToHeaders` / `applyToCookies` before
 * the 64 KiB budget loop runs in {@link enforceBudget}.
 */
function assembleMetadata(input: {
  args: NormalisedArgs;
  captured: CapturedFields;
  requestedUrl: string;
  finalUrl: string;
  status: number;
  contentType: string | undefined;
  bytesReceived: number;
  truncated: boolean;
  truncatedAt?: number;
}): WebFetchMetadata {
  const { args, captured } = input;

  const headersIn = args.includeHeaders ? captured.headers : undefined;
  const cookiesIn = captured.cookies;
  const redactedHeaders =
    headersIn !== undefined
      ? applyToHeaders(headersIn, args.redactSensitive)
      : undefined;
  const redactedCookies = applyToCookies(cookiesIn, args.redactSensitive);

  const tlsIn = args.includeTls ? captured.tls : undefined;
  const timingIn = args.includeTiming ? captured.timing : undefined;
  const redirectChainIn = args.includeRedirectChain
    ? captured.redirectChain
    : undefined;

  const budgeted = enforceBudget({
    ...(redactedHeaders !== undefined ? { headers: redactedHeaders } : {}),
    ...(tlsIn !== undefined ? { tls: tlsIn } : {}),
    ...(timingIn !== undefined ? { timing: timingIn } : {}),
    ...(redirectChainIn !== undefined ? { redirectChain: redirectChainIn } : {}),
    cookies: redactedCookies,
  });

  const meta: WebFetchMetadata = {
    requestedUrl: input.requestedUrl,
    finalUrl: input.finalUrl,
    status: input.status,
    resolvedIp: captured.resolvedIp,
    finalHostname: captured.finalHostname,
    mode: args.responseMode,
    bytesReceived: input.bytesReceived,
    truncated: input.truncated,
    budget: { metadataBytes: budgeted.metadataBytes, cap: METADATA_BUDGET_BYTES },
  };
  if (input.contentType !== undefined) meta.contentType = input.contentType;
  if (input.truncatedAt !== undefined) meta.truncatedAt = input.truncatedAt;
  if (budgeted.headers !== undefined) meta.headers = budgeted.headers;
  if (budgeted.tls !== undefined) meta.tls = budgeted.tls;
  if (budgeted.timing !== undefined) meta.timing = budgeted.timing;
  if (budgeted.redirectChain !== undefined)
    meta.redirectChain = budgeted.redirectChain;
  if (budgeted.cookies !== undefined) meta.cookies = budgeted.cookies;
  return meta;
}

function assembleEmptyMetadata(input: {
  args: NormalisedArgs;
  requestedUrl: string;
  finalUrl: string;
  status: number;
}): WebFetchMetadata {
  const emptyTiming: TimingInfo = { dnsMs: 0, tcpMs: 0, ttfbMs: 0, totalMs: 0 };
  const budgeted = enforceBudget({
    ...(input.args.includeHeaders ? { headers: {} as HeaderMap } : {}),
    ...(input.args.includeTiming ? { timing: emptyTiming } : {}),
    ...(input.args.includeRedirectChain
      ? { redirectChain: [] as RedirectChain }
      : {}),
    cookies: [] as CookieInfo[],
  });

  const meta: WebFetchMetadata = {
    requestedUrl: input.requestedUrl,
    finalUrl: input.finalUrl,
    status: input.status,
    resolvedIp: "",
    finalHostname: tryHostname(input.finalUrl),
    mode: input.args.responseMode,
    bytesReceived: 0,
    truncated: false,
    budget: { metadataBytes: budgeted.metadataBytes, cap: METADATA_BUDGET_BYTES },
  };
  if (budgeted.headers !== undefined) meta.headers = budgeted.headers;
  if (budgeted.timing !== undefined) meta.timing = budgeted.timing;
  if (budgeted.redirectChain !== undefined)
    meta.redirectChain = budgeted.redirectChain;
  if (budgeted.cookies !== undefined) meta.cookies = budgeted.cookies;
  return meta;
}

function tryHostname(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}
