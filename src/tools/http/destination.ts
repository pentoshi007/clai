import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { Agent } from "undici";
import { isLoopbackScopeTarget } from "../../store/scope-targets.js";
import { closeAgents, createPinnedAgent } from "./agents.js";

export interface NetworkHopRequest {
  readonly method: string;
  readonly localProbe: boolean;
  readonly hostOverride: string | undefined;
}

export type NetworkHopAuthorizer = (
  url: string,
  resolvedAddresses: string[],
  request: NetworkHopRequest,
) => Promise<{ allowed: boolean; reason: string }> | { allowed: boolean; reason: string };

export class HttpPolicyError extends Error {
  constructor(destination: URL, reason: string) {
    super(`OUT_OF_SCOPE: request not sent to ${destination.origin}${destination.pathname}: ${reason}`);
  }
}

async function resolveHosts(host: string, signal: AbortSignal): Promise<string[]> {
  signal.throwIfAborted();
  if (isIP(host)) return [host];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const dns = lookup(host, { all: true }).then((resolved) => [...new Set(resolved.map(({ address }) => address))], () => []);
    const deadline = new Promise<string[]>((resolve, reject) => {
      timer = setTimeout(() => resolve([]), 10_000);
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    return await Promise.race([dns, deadline]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

export function createDestinationPolicy(insecureTls: boolean, authorize?: NetworkHopAuthorizer) {
  const addresses = new Map<string, string[]>();
  const agents = new Map<string, Agent>();

  return {
    async check(destination: URL, request: NetworkHopRequest, signal: AbortSignal): Promise<Agent> {
      if (destination.protocol !== "http:" && destination.protocol !== "https:") {
        throw new HttpPolicyError(destination, `refusing non-http(s) scheme: ${destination.protocol}`);
      }
      const hostname = destination.hostname.replace(/^\[|\]$/g, "");
      const resolved = addresses.get(hostname) ?? await resolveHosts(hostname, signal);
      if (resolved.length) addresses.set(hostname, resolved);
      if (authorize) {
        const decision = await authorize(destination.href, resolved, request);
        if (!decision.allowed) throw new HttpPolicyError(destination, decision.reason);
      }
      const local = isLoopbackScopeTarget(hostname);
      if (local && (!resolved.length || resolved.some((ip) => !isLoopbackScopeTarget(ip)))) {
        throw new HttpPolicyError(destination, "DNS resolution is not confined to loopback");
      }
      signal.throwIfAborted();
      const key = JSON.stringify([destination.protocol, hostname, resolved]);
      const existing = agents.get(key);
      if (existing) return existing;
      const agent = createPinnedAgent(resolved, insecureTls && destination.protocol === "https:", !authorize && !local);
      agents.set(key, agent);
      return agent;
    },
    close: () => closeAgents([...agents.values()]),
  };
}
