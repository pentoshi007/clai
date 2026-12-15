import type { Agent } from "undici";
import { isLoopbackScopeTarget as isLoopbackHost } from "../../store/scope-targets.js";
import { createDestinationPolicy, HttpPolicyError, type NetworkHopAuthorizer } from "./destination.js";
import { snapshotHeaders, type RedirectHop } from "./evidence-format.js";
import { DEFAULT_RETRIES, RETRY_STATUSES, clampRetries, clampTimeoutMs, drainResponse, formatTlsNetworkError, isConnectionRefusedError, retryDelayMs, sleep } from "./retry-policy.js";

interface HttpExchange {
  readonly response: Response;
  readonly usedUrl: string;
  readonly finalMethod: string;
  readonly redirectHops: RedirectHop[];
}

export interface HttpResponse extends HttpExchange {
  signal: AbortSignal;
  attempts: number;
  lastNetworkError: unknown;
  cleanup: () => Promise<void>;
}

type RequestResult = { error: string } | HttpResponse;

export interface HttpTransportOptions {
  method?: string | undefined;
  body?: string | undefined;
  headers?: Record<string, string> | undefined;
  iOwnThis?: boolean | undefined;
  retries?: number | undefined;
  timeoutMs?: number | undefined;
  forwardSensitiveHeaders?: boolean | undefined;
  insecureTls?: boolean | undefined;
  signal?: AbortSignal | undefined;
  authorizeHop?: NetworkHopAuthorizer | undefined;
}

export function loopbackUrlCandidates(url: string): string[] {
  let base: URL;
  try { base = new URL(url); } catch { return [url]; }
  if (!isLoopbackHost(base.hostname)) return [url];
  const alternatives = ["localhost", "127.0.0.1", "[::1]"];
  const primary = base.hostname;
  return [...new Set([primary, ...alternatives].map((host) => {
    const candidate = new URL(base);
    candidate.hostname = host;
    return candidate.href;
  }))];
}

function requestHeaders(values: HttpTransportOptions["headers"]): Headers {
  const headers = new Headers(values);
  const defaults = {
    "user-agent": "Mozilla/5.0 (compatible; clai/1.0; +https://github.com/pentoshi007/clai) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
    accept: "text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.5",
    "accept-language": "en-US,en;q=0.8",
  };
  for (const [key, value] of Object.entries(defaults)) {
    if (!headers.has(key)) headers.set(key, value);
  }
  return headers;
}

interface RequestState {
  readonly url: string;
  readonly method: string;
  readonly body: string | undefined;
  readonly headers: Headers;
  readonly localProbe: boolean;
}

interface DispatchState {
  attempts: number;
  usedUrl: string;
  lastNetworkError?: unknown;
}

function redirectRequest(request: RequestState, destination: URL, status: number, forwardSensitive: boolean): RequestState {
  const rewrite = request.method !== "HEAD" && (status === 303 || (request.method === "POST" && [301, 302].includes(status)));
  const headers = new Headers(request.headers);
  if (new URL(request.url).origin !== destination.origin) {
    headers.delete("host");
    if (!forwardSensitive) {
      for (const name of ["authorization", "proxy-authorization", "cookie"]) headers.delete(name);
    }
  }
  if (rewrite) {
    for (const name of ["content-length", "content-type", "transfer-encoding"]) headers.delete(name);
  }
  return {
    url: destination.href,
    method: rewrite ? "GET" : request.method,
    body: rewrite ? undefined : request.body,
    headers,
    localProbe: request.localProbe && isLoopbackHost(destination.hostname),
  };
}

async function followRedirects(
  initial: RequestState,
  options: HttpTransportOptions,
  access: ReturnType<typeof createDestinationPolicy>,
  signal: AbortSignal,
  dispatch: DispatchState,
): Promise<HttpExchange> {
  let request = initial;
  const redirectHops: RedirectHop[] = [];
  for (;;) {
    dispatch.usedUrl = request.url;
    const dispatcher = await access.check(new URL(request.url), {
      method: request.method,
      localProbe: request.localProbe,
      hostOverride: request.headers.get("host") ?? undefined,
    }, signal);
    const init: RequestInit & { dispatcher: Agent } = {
      method: request.method,
      headers: request.headers,
      ...(request.body !== undefined ? { body: request.body } : {}),
      redirect: "manual",
      signal,
      dispatcher,
    };
    const response = await fetch(request.url, init);
    const location = response.headers.get("location");
    if (!(response.status >= 300 && response.status < 400 && location)) {
      return { response, usedUrl: request.url, finalMethod: request.method, redirectHops };
    }
    await drainResponse(response);
    if (redirectHops.length >= 10) throw new Error("Too many redirects (maximum 10)");
    redirectHops.push({
      status: response.status,
      statusText: response.statusText,
      method: request.method,
      url: request.url,
      location,
      headers: snapshotHeaders(response.headers),
    });
    request = redirectRequest(request, new URL(location, request.url), response.status, options.forwardSensitiveHeaders === true);
  }
}

function startAttempt(timeoutMs: number, parent: AbortSignal | undefined) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const abort = () => controller.abort(parent?.reason);
  parent?.addEventListener("abort", abort, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parent?.removeEventListener("abort", abort);
    },
  };
}

function retryDelay(error: unknown, options: HttpTransportOptions, attempts: number, retries: number, ownedLoopback: boolean): number | "next" {
  if (error instanceof HttpPolicyError || options.signal?.aborted) throw error;
  if (ownedLoopback && isConnectionRefusedError(error)) {
    return attempts <= Math.max(retries, 4) ? Math.min(400 * attempts, 1_500) : "next";
  }
  if (attempts > retries) throw error;
  return retryDelayMs(attempts);
}

function attemptFailure(error: unknown, signal: AbortSignal, options: HttpTransportOptions): unknown {
  if (!signal.aborted || options.signal?.aborted || error instanceof HttpPolicyError) return error;
  return new Error(`Request timed out after ${clampTimeoutMs(options.timeoutMs)}ms`);
}

function retrySettings(initial: RequestState, options: HttpTransportOptions) {
  const reads = initial.method === "GET" || initial.method === "HEAD";
  return {
    retries: reads ? clampRetries(options.retries ?? DEFAULT_RETRIES) : 0,
    ownedLoopback: reads && initial.localProbe && options.iOwnThis === true,
  };
}

async function requestCandidate(
  initial: RequestState,
  options: HttpTransportOptions,
  access: ReturnType<typeof createDestinationPolicy>,
  dispatch: DispatchState,
): Promise<HttpResponse | undefined> {
  const timeout = clampTimeoutMs(options.timeoutMs);
  const { retries, ownedLoopback } = retrySettings(initial, options);
  for (let attempt = 1; ; attempt += 1) {
    options.signal?.throwIfAborted();
    dispatch.attempts += 1;
    const lease = startAttempt(timeout, options.signal);
    let retain = false;
    let delay: number;
    try {
      const exchange = await followRedirects(initial, options, access, lease.signal, dispatch);
      if (attempt > retries || !RETRY_STATUSES.has(exchange.response.status)) {
        retain = true;
        return {
          ...exchange, signal: lease.signal, attempts: dispatch.attempts, lastNetworkError: dispatch.lastNetworkError,
          cleanup: async () => {
            lease.cleanup();
            await access.close();
          },
        };
      }
      await drainResponse(exchange.response);
      delay = retryDelayMs(attempt);
    } catch (error) {
      const failure = attemptFailure(error, lease.signal, options);
      dispatch.lastNetworkError = failure;
      const wait = retryDelay(failure, options, attempt, retries, ownedLoopback);
      if (wait === "next") return undefined;
      delay = wait;
    } finally {
      if (!retain) lease.cleanup();
    }
    await sleep(delay);
  }
}

export async function requestHttp(url: string, target: URL, method: string, options: HttpTransportOptions): Promise<RequestResult> {
  const isLocalRead = isLoopbackHost(target.hostname) && /^(?:GET|HEAD|OPTIONS)$/.test(method);
  const canFallback = options.iOwnThis && isLocalRead && method !== "OPTIONS";
  const candidates = canFallback ? loopbackUrlCandidates(url) : [url];
  const dispatch: DispatchState = { attempts: 0, usedUrl: url };
  const access = createDestinationPolicy(Boolean(options.insecureTls), options.authorizeHop);
  try {
    const headers = requestHeaders(options.headers);
    const body = method === "GET" || method === "HEAD" ? undefined : options.body;
    for (const candidate of candidates) {
      const result = await requestCandidate({ url: candidate, method, body, headers, localProbe: isLocalRead }, options, access, dispatch);
      if (result) return result;
    }
    throw dispatch.lastNetworkError ?? new Error("No response was received");
  } catch (error) {
    await access.close();
    if (error instanceof HttpPolicyError) return { error: error.message };
    const tried = candidates.length > 1 ? ` (tried ${candidates.join(" → ")})` : "";
    const detail = formatTlsNetworkError(error, dispatch.usedUrl);
    return { error: `Network error after ${dispatch.attempts} attempt${dispatch.attempts === 1 ? "" : "s"}${tried}: ${detail}` };
  }
}
