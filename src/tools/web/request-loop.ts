
import { normalizeScopeTarget, scopeTargetStatus } from "../../store/scope.js";
import { classify as classifyIp, classifyHost, isAllowedScheme } from "./ssrf-guard.js";
import { MAX_REDIRECT_HOPS } from "./types.js";
import type { WebFetchError } from "./types.js";
import { type RequestLoopContext, type TerminalResponse, issueHop, networkError } from "./issue-hop.js";
export { timeoutError } from "./issue-hop.js";
export { networkError };
export type { DnsLookupFn, HttpRequestFn, HttpsRequestFn, NormalisedArgs } from "./issue-hop.js";

function scopeRefusal(scope: RequestLoopContext["scope"], target: string, url: string): WebFetchError | undefined {
  if (!scope) return undefined;
  if (scope.configurationError) return { kind: "scope-denied", url, message: "SCOPE_UNAVAILABLE: engagement scope is invalid or unreadable; request not sent" };
  if (!scope.excludedTargets?.length || scopeTargetStatus(target, scope) !== "excluded") return undefined;
  return { kind: "scope-denied", url, message: `OUT_OF_SCOPE: ${normalizeScopeTarget(target)} is explicitly excluded; request not sent` };
}

export function schemeOf(raw: string): string {
  const m = raw.match(/^([a-z][a-z0-9+.\-]*):/i);
  return m && typeof m[1] === "string" ? `${m[1]}:` : raw;
}

type RequestLoopResult =
  | { ok: true; lastUrl: string; response: TerminalResponse }
  | { ok: false; lastUrl: string; error: WebFetchError };

async function resolveHop(ctx: RequestLoopContext, url: string, hostname: string) {
  ctx.capture.setHopContext(hostname);
  const excluded = scopeRefusal(ctx.scope, hostname, url);
  if (excluded) return excluded;
  const blocked = classifyHost(hostname);
  if (blocked) return blockedAddress(url, hostname, hostname, blocked.class);

  const start = ctx.now();
  try {
    const { address, family } = await ctx.dnsLookupFn(hostname, { family: 0 });
    ctx.capture.markDnsResolved(ctx.now() - start, address);
    const refused = scopeRefusal(ctx.scope, address, url);
    if (refused) return refused;
    const ipClass = classifyIp(address);
    if (ipClass) return blockedAddress(url, hostname, address, ipClass.class);
    const resolvedFamily: 4 | 6 = family === 6 ? 6 : 4;
    return { resolvedIp: address, resolvedFamily };
  } catch (err) {
    return networkError(url, err, "DNS resolution failed");
  }
}

function blockedAddress(url: string, hostname: string, address: string, kind: string): WebFetchError {
  return { kind: "blocked-address", message: `Refusing to fetch ${kind} address ${address} (host=${hostname})`, url };
}

export async function runRequestLoop(ctx: RequestLoopContext): Promise<RequestLoopResult> {
  let lastUrl = ctx.args.url;
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    ctx.controller.signal.throwIfAborted();
    if (!isAllowedScheme(lastUrl)) {
      const error: WebFetchError = { kind: "blocked-scheme", message: `Refusing scheme: ${schemeOf(lastUrl)}`, url: lastUrl };
      return { ok: false, lastUrl, error };
    }
    const parsed = new URL(lastUrl);
    const destination = await resolveHop(ctx, lastUrl, parsed.hostname.replace(/^\[|\]$/g, ""));
    if ("kind" in destination) return { ok: false, lastUrl, error: destination };

    ctx.controller.signal.throwIfAborted();
    const response = await issueHop({ ctx, currentUrl: lastUrl, parsed, ...destination });
    if (response.kind === "error") return { ok: false, lastUrl, error: response.error };
    if (response.kind === "terminal") {
      ctx.capture.addRedirectHop(lastUrl, response.status);
      return { ok: true, lastUrl, response };
    }
    ctx.capture.addRedirectHop(lastUrl, response.status, response.location);
    try {
      lastUrl = new URL(response.location, parsed).toString();
    } catch {
      const message = `web.fetch: redirect Location is not a valid URL: ${response.location}`;
      return { ok: false, lastUrl, error: { kind: "validation", message, url: lastUrl } };
    }
  }
  const message = `web.fetch: exceeded ${MAX_REDIRECT_HOPS}-redirect limit (last url=${lastUrl})`;
  return { ok: false, lastUrl, error: { kind: "redirect-limit", message, url: lastUrl } };
}
