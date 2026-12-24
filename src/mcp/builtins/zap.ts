import { computeConfigSignature } from "../discovery.js";
import type { McpTransportError } from "../transport.js";
import type { McpServerDefinition } from "../types.js";

export const DEFAULT_ZAP_URL = "https://localhost:8282";

function zapPort(url: URL): string {
  if (url.port) return url.port;
  return url.protocol === "https:" ? "443" : "80";
}

export function zapHttpOrigin(url: URL): string {
  const host = url.hostname === "[::1]" ? "[::1]" : "127.0.0.1";
  return `http://${host}:${zapPort(url)}`;
}

function httpIssue(status: number, url: URL): string {
  if (status === 401) return "ZAP HTTP 401: run /mcp setup zap and paste the Security Key from Options → MCP Integration without Bearer.";
  if (status === 403 && url.protocol === "http:") {
    return `ZAP HTTP 403: if Secure Only is on, use /mcp setup zap → https://localhost:${zapPort(url)} and trust ZAP's root CA.`;
  }
  if (status === 403) return "ZAP HTTP 403: check the port and key in Options → MCP Integration, then run /mcp setup zap.";
  if (status === 404 || status === 405) {
    return `ZAP HTTP ${status}: use /mcp setup zap with the MCP Integration port, not the proxy port. Leave off /mcp.`;
  }
  return `ZAP HTTP ${status}: check ZAP's Output tab, then run /mcp reconnect zap.`;
}

function certificateIssue(url: URL, reason: string): string | undefined {
  if (/ERR_TLS_CERT_ALTNAME_INVALID|hostname.*does not match/i.test(reason)) {
    return "ZAP certificate hostname mismatch. Run /mcp setup zap with the loopback hostname on the certificate.";
  }
  if (/CERT_HAS_EXPIRED|certificate has expired/i.test(reason)) {
    return "ZAP: expired certificate. Check the clock and renew the certificate in Options → Network → Server Certificates.";
  }
  const untrusted = /SELF_SIGNED_CERT|UNABLE_TO_GET_ISSUER_CERT|UNABLE_TO_VERIFY_LEAF_SIGNATURE|CERT_UNTRUSTED/i;
  const missingIssuer = /self[- ]signed certificate|unable to get (local )?issuer certificate|unable to verify the first certificate/i;
  if (untrusted.test(reason) || missingIssuer.test(reason)) {
    return `ZAP: untrusted cert. Set NODE_EXTRA_CA_CERTS to the CA file. If Secure Only is off: /mcp setup zap → ${zapHttpOrigin(url)}`;
  }
}

export function zapConnectionIssue(origin: string, error: McpTransportError): string | undefined {
  const url = new URL(origin);
  if (error.status) return httpIssue(error.status, url);
  const reason = `${error.networkCode ?? ""} ${error.message}`;
  if (error.kind === "timeout" || /ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|ConnectionTimedOut/i.test(reason)) {
    return `ZAP timed out on port ${zapPort(url)}. Check Options → MCP Integration, then run /mcp reconnect zap.`;
  }
  if (error.kind !== "network") return;
  if (/ECONNREFUSED|connection ?refused/i.test(reason)) {
    return `ZAP: connection refused on port ${zapPort(url)}. In Options → MCP Integration, check Enable MCP Server and verify the port.`;
  }
  return certificateIssue(url, reason) ?? `Cannot reach ZAP on port ${zapPort(url)}. Check the port in Options → MCP Integration and /mcp setup zap.`;
}

export function zapDefinition(env: Readonly<Record<string, string | undefined>>): McpServerDefinition {
  const key = env.ZAP_MCP_KEY?.trim() || env.ZAP_MCP_SECURITY_KEY?.trim();
  const config = {
    transport: "http", url: env.ZAP_MCP_URL?.trim() || DEFAULT_ZAP_URL,
    headers: { Authorization: key ?? "" }, auth: { kind: "none" }, connectTimeoutMs: 15_000,
  } as const;
  const toolSelection = "all" as const;
  return {
    name: "zap", config, toolSelection, disabled: false, secretValues: key ? [key] : [],
    signature: computeConfigSignature(config, toolSelection),
    source: { kind: "clai-builtin", path: "ZAP · full local ZAP tools · ZAP_MCP_KEY", rank: Number.MAX_SAFE_INTEGER },
  };
}
