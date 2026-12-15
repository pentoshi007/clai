import { httpFetch, isLoopbackHost } from "../http.js";
import { webFetch } from "../web/fetch.js";
import { FETCH_INLINE_BYTES } from "../web/fetch-text.js";
import { webSearch } from "../web/search.js";
import { MIN_FETCH_TIMEOUT_MS, SEARCH_TIMEOUT_MS, type WebFetchArgs } from "../web/types.js";
import type { ToolRunOptions, ToolHandler } from "../tool-types.js";
import { optionalBoolean, optionalNumber, optionalResponseMode, optionalString, requireString } from "./args.js";
import { extractResultUrls } from "../registry.js";

function pageArgs(args: Record<string, unknown>): WebFetchArgs {
  const page: WebFetchArgs = { url: requireString(args, "url") };
  for (const key of ["maxBytes", "timeoutMs", "topLines", "bottomLines", "maxOutputBytes"] as const) {
    const value = optionalNumber(args, key);
    if (value !== undefined) page[key] = value;
  }
  const mode = optionalResponseMode(args, "responseMode");
  if (mode) page.responseMode = mode;
  const part = optionalString(args, "responsePart");
  if (part === "full" || part === "body" || part === "headers") page.responsePart = part;
  return page;
}

function requestHeaders(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const headers: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") headers[key] = entry;
  }
  return headers;
}

function localRead(url: string, method = "GET"): boolean {
  return /^(?:GET|HEAD)$/i.test(method) && URL.canParse(url) && isLoopbackHost(new URL(url).hostname);
}

async function fetchSearchPage(url: string, progress: string, deadline: number, options: ToolRunOptions): Promise<string> {
  const label = `── PAGE: ${url}`;
  if (options.signal?.aborted) return `${label} (aborted)`;
  options.onOutput?.(`fetchTop [${progress}]: ${url}\n`, "stdout");
  const timeoutMs = deadline - Date.now();
  if (timeoutMs < MIN_FETCH_TIMEOUT_MS) return `${label} (skipped: web.search deadline exhausted)`;
  try {
    const page = await webFetch({ url, responseMode: "readable", includeHeaders: false, timeoutMs }, options);
    return `${label} ${page.ok ? "" : "(fetch failed)"}\n${page.output.trim()}`;
  } catch (error) {
    return `${label} (fetch error: ${error instanceof Error ? error.message : String(error)})`;
  }
}

export const toolRegistry_WEB: Record<string, ToolHandler> = {
  async "http.fetch"(args, options) {
    const { url, ...page } = pageArgs(args);
    const method = optionalString(args, "method");
    return httpFetch(url, {
      ...page,
      method,
      body: optionalString(args, "body"),
      headers: requestHeaders(args.headers),
      iOwnThis: args.iOwnThis === true || args.own === true || localRead(url, method),
      retries: optionalNumber(args, "retries"),
      forwardSensitiveHeaders: optionalBoolean(args, "forwardSensitiveHeaders"),
      insecureTls: args.insecureTls === true || args.tlsInsecure === true || args.insecure === true,
      signal: options?.signal,
      fetchInlineBytes: options?.fetchInlineBytes,
      authorizeHop: options?.authorizeNetworkHop,
    });
  },
  async "web.search"(args, options = {}) {
    const query = requireString(args, "query");
    const maxResults = optionalNumber(args, "maxResults");
    const timeoutMs = optionalNumber(args, "timeoutMs") ?? SEARCH_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    const result = await webSearch(
      { query, ...(maxResults !== undefined ? { maxResults } : {}) },
      { ...(options.signal ? { signal: options.signal } : {}), timeoutMs: Math.max(1, timeoutMs) },
    );
    const want = Math.min(3, Math.floor(optionalNumber(args, "fetchTop") ?? 0));
    if (!result.ok || want <= 0) return result;
    const urls = extractResultUrls(result.output).slice(0, want);
    if (!urls.length) return result;
    if (options.signal?.aborted) {
      return { ...result, ok: false, output: `${result.output}\n\n(aborted before fetchTop)`, exitCode: 130 };
    }
    options.onOutput?.(`fetchTop: reading ${urls.length} page(s)…\n`, "stdout");
    const remaining = (options.fetchInlineBytes ?? FETCH_INLINE_BYTES) - Buffer.byteLength(result.output);
    const fetchInlineBytes = Math.max(4096, Math.floor(remaining / urls.length) - 512);
    const pages = await Promise.all(urls.map((url, i) =>
      fetchSearchPage(url, `${i + 1}/${urls.length}`, deadline, { ...options, fetchInlineBytes }),
    ));
    return { ...result, output: `${result.output}\n\n${pages.join("\n\n")}` };
  },
  async "web.fetch"(args, options) {
    const page = pageArgs(args);
    for (const key of ["includeHeaders", "includeTls", "includeTiming", "includeRedirectChain", "redactSensitive"] as const) {
      const value = optionalBoolean(args, key);
      if (value !== undefined) page[key] = value;
    }
    return webFetch(page, options);
  },
};
