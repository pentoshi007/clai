import type { ToolResult } from "../../types.js";
import { auditLog } from "../../store/logs.js";
import { loadScopeForSession } from "../../store/scope.js";
import type { ToolRunOptions } from "../registry.js";
import { selectOutput } from "../output-selection.js";
import { webFetchCore, type WebFetchCoreOptions } from "./fetch-core.js";
import { presentFetch } from "./fetch-output.js";
import { discardFetchFile, FETCH_INLINE_BYTES } from "./fetch-text.js";
import { buildFetchAuditPayload } from "./audit.js";
import type { WebFetchArgs, WebFetchMetadata, WebFetchOutcome } from "./types.js";

export interface WebFetchOptions extends ToolRunOptions {
  core?: WebFetchCoreOptions;
}

export async function webFetch(args: WebFetchArgs, options: WebFetchOptions = {}): Promise<ToolResult> {
  const startedAt = Date.now();
  const inlineBytes = options.fetchInlineBytes ?? options.core?.inlineBytes ?? FETCH_INLINE_BYTES;
  const core: WebFetchCoreOptions = {
    ...options.core,
    inlineBytes,
    scope: options.core?.scope ?? await loadScopeForSession(options.sessionId),
    ...(options.signal ? { signal: options.signal } : {}),
  };
  const outcome = await webFetchCore(args, core);
  void auditLog("tool.web_fetch", buildFetchAuditPayload(outcome)).catch(() => undefined);
  if (!outcome.ok && outcome.error?.kind !== "http-error") return renderError(outcome, args);
  const meta = outcome.metadata;
  try {
    return await presentFetch(outcome, args, {
      ok: outcome.ok,
      prefix: responsePrefix(meta, args),
      bytesReceived: meta.bytesReceived,
      truncated: meta.truncated,
      elapsedMs: Date.now() - startedAt,
      inlineBytes,
      signal: core.signal,
    });
  } catch (error) {
    await discardFetchFile(outcome.binaryPath);
    const reason = error instanceof Error ? error.message : String(error);
    return { ok: false, output: `web.fetch: ${reason}`, exitCode: core.signal?.aborted ? 130 : 1 };
  }
}

function responsePrefix(meta: WebFetchMetadata, args: WebFetchArgs): string {
  if (args.responsePart === "body") return "";
  const hasDiagnostics = [meta.headers, meta.tls, meta.timing, meta.redirectChain].some(Boolean);
  const limited = meta.truncated ? ` (limited by maxBytes=${meta.bytesReceived})` : "";
  if (!hasDiagnostics && meta.mode === "readable") {
    return [
      `URL: ${meta.finalUrl}`,
      `Status: ${meta.status}${meta.contentType ? ` (${meta.contentType})` : ""}`,
      `Bytes: ${meta.bytesReceived}${limited}`,
      "",
      "Content:",
      "",
    ].join("\n");
  }
  const summary = `${meta.finalUrl} ${meta.status}${meta.contentType ? ` ${meta.contentType}` : ""}`;
  const second = `mode=${meta.mode}  resolvedIp=${meta.resolvedIp || "?"}  bytes=${meta.bytesReceived}${limited}`;
  const block = `${summary}\n${second}\n\n${JSON.stringify(meta, null, 2)}`;
  return args.responsePart === "headers" ? block : `${block}\n\n---\n`;
}

function renderError(outcome: WebFetchOutcome, args: WebFetchArgs): ToolResult {
  const { error, metadata } = outcome;
  const head = error?.message ?? "web.fetch failed";
  const body = JSON.stringify({
    error,
    requestedUrl: metadata.requestedUrl,
    finalUrl: metadata.finalUrl,
    resolvedIp: metadata.resolvedIp,
    finalHostname: metadata.finalHostname,
    headers: metadata.headers,
  }, null, 2);
  const rendered = args.responsePart === "body" ? head : `${head}\n\n${body}`;
  const output = selectOutput(rendered, args);
  return { ok: false, output, truncated: output !== rendered, exitCode: 1 };
}
