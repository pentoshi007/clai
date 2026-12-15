import type { ToolDefinition } from "../../types.js";
import { def } from "./define.js";
import { fetchOptions } from "./fetch-options.js";

export const TOOL_DEFINITIONS_WEB_1: ToolDefinition[] = [
  def(
    "http.fetch",
    "Raw HTTP evidence for protocol, API and private targets: status, redirect and final headers/cookies, decoded source and captured-body SHA-256. Prefer web.fetch for public reading. Omit limits on first fetch. Oversized results return a searchable file when allowed; use fs.read on that path instead of refetching. Cross-origin redirects strip credentials by default. TLS fingerprint: web.fetch includeTls.",
    {
      type: "object",
      properties: {
        ...fetchOptions,
        method: { type: "string" },
        body: { type: "string" },
        headers: { type: "object", additionalProperties: { type: "string" } },
        iOwnThis: { type: "boolean" },
        own: { type: "boolean" },
        retries: { type: "integer", description: "Retry transient 5xx/429 (default 0 for honest evidence)" },
        responseMode: {
          type: "string", enum: ["raw", "readable"],
          description: "Raw response source (default, preserves comments/tags/attributes) or readable page text.",
        },
        forwardSensitiveHeaders: {
          type: "boolean",
          description: "Forward Authorization, Proxy-Authorization, and Cookie across an origin-changing redirect (default false; use only when explicitly intended).",
        },
        insecureTls: {
          type: "boolean",
          description: "Skip TLS cert/hostname verification (https://IP, self-signed labs). Authorized testing only; evidence notes verification was disabled.",
        },
        tlsInsecure: { type: "boolean", description: "Alias of insecureTls" },
      },
      required: ["url"],
      additionalProperties: false,
    },
    { readOnly: true, askMode: true },
  ),
];
