import { argumentHint, isArgumentRejection, type McpFailureContext, type McpFailureHint } from "../mcp/argument-hint.js";
import type { ReaAvailability } from "./availability.js";

const PATH_KEYS = /^(?:path|file|file_path|filepath|binary|binary_path|app|app_path|executable|input|input_path|target|target_path)$/i;
const TARGET_CODES = new Set(["architecture_unsupported", "target_format_unsupported", "target_kind_unsupported", "target_unsupported"]);
const MISSING_CODES = new Set(["not_configured", "executable_missing"]);
const OPEN_TOOL = "open_binary";
const PROVIDER_ID = /^[a-z][a-z0-9-]{0,31}$/;
const REJECTION_CODE = /^[a-z][a-z0-9_]{0,47}$/;
const MAX_SUMMARY_CHARS = 120;

interface Rejection {
  readonly provider: string;
  readonly code: string;
  readonly architectures: readonly string[];
  readonly format: string | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorOf(output: string): Record<string, unknown> | undefined {
  const text = output.trimStart();
  if (!text.startsWith("{")) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) && isRecord(parsed.error) ? parsed.error : undefined;
  } catch {
    return undefined;
  }
}

function rejections(details: Record<string, unknown>): Rejection[] {
  if (!Array.isArray(details.rejections)) return [];
  return details.rejections.flatMap((entry): Rejection[] => {
    if (!isRecord(entry) || typeof entry.provider_id !== "string" || !PROVIDER_ID.test(entry.provider_id)) return [];
    if (typeof entry.code !== "string" || !REJECTION_CODE.test(entry.code)) return [];
    const diagnostics = isRecord(entry.diagnostics) ? entry.diagnostics : {};
    const architectures = Array.isArray(diagnostics.available_architectures)
      ? diagnostics.available_architectures.filter((value): value is string => typeof value === "string" && /^[A-Za-z0-9_]{1,16}$/.test(value))
      : [];
    return [{
      provider: entry.provider_id,
      code: entry.code,
      architectures,
      format: typeof diagnostics.target_format === "string" && PROVIDER_ID.test(diagnostics.target_format) ? diagnostics.target_format : undefined,
    }];
  });
}

function thinSlice(entries: readonly Rejection[]): string {
  const architectures = [...new Set(entries.flatMap(entry => entry.architectures))];
  return `This target is a universal Mach-O${architectures.length ? ` (${architectures.join(", ")})` : ""}. Thin one slice into the session scratch directory, for example lipo "<path>" -thin <arch> -output "<scratch>/<name>-<arch>", call ${OPEN_TOOL} on that file, then retry.`;
}

function describe({ code, format }: Rejection): string {
  switch (code) {
    case "not_configured": return "not configured";
    case "executable_missing": return "launcher or runtime missing";
    case "architecture_unsupported": return format === "mach-o-universal" ? "cannot open a universal Mach-O" : "does not support this architecture";
    case "target_format_unsupported": return "does not support this file format";
    default: return code.replace(/_/g, " ").slice(0, MAX_SUMMARY_CHARS);
  }
}

function providerFailure(operation: string, error: Record<string, unknown>): string | undefined {
  const details = isRecord(error.details) ? error.details : undefined;
  if (!details || !Array.isArray(details.candidate_ids) || details.candidate_ids.length === 0) return undefined;
  const found = rejections(details);
  if (found.length === 0) return undefined;
  const tool = typeof details.operation === "string" && /^[A-Za-z0-9_]{1,64}$/.test(details.operation) ? details.operation : operation;
  const byProvider = new Map<string, Rejection[]>();
  for (const entry of found) byProvider.set(entry.provider, [...(byProvider.get(entry.provider) ?? []), entry]);
  const states = [...byProvider].map(([provider, entries]) => `${provider}: ${[...new Set(entries.map(describe))].join(" and ")}`);
  const allMissing = details.candidate_ids.every(id => byProvider.get(id)?.some(entry => MISSING_CODES.has(entry.code)));
  const blockedByTarget = [...byProvider.values()].some((entries) => entries.every((entry) => TARGET_CODES.has(entry.code)));
  const lines = [`REA ${tool} needs an analysis engine (tools marked ^) and none can serve this target now:`, ...states.map((state) => `- ${state}`)];
  if (blockedByTarget && found.some(entry => entry.format === "mach-o-universal")) lines.push(thinSlice(found));
  if (allMissing && (!details.requested_provider_id || details.requested_provider_id === "auto")) {
    lines.push("No engine is ready. Do not retry this or other ^ tools and do not install anything yourself: tell the user to run /rea engines (it can install Ghidra on request), and continue with # tools that lack ^ and other REA tools.");
  }
  return lines.join("\n");
}

function outsideSchema(context: McpFailureContext): string[] {
  const known = new Set(Object.keys(context.tool.inputSchema.properties));
  return Object.keys(context.args).filter((key) => !known.has(key));
}

function unsupportedTarget(details: Record<string, unknown>): string | undefined {
  const id = details.requested_provider_id;
  if (typeof id !== "string" || !PROVIDER_ID.test(id)) return undefined;
  const rejected = rejections(details).filter(entry => (id === "auto" || id === entry.provider) && TARGET_CODES.has(entry.code));
  if (!rejected.length) return undefined;
  const format = rejected.find(entry => entry.format)?.format;
  const subject = id === "auto" ? "Automatic provider selection" : id;
  const why = `${subject} rejected this ${format ?? "target"} input. `;
  if (format === "mach-o-universal") return why + thinSlice(rejected);
  if (format === "javascript" || format === "asar") return why + "Use analyze_javascript_application directly; inspect its schema for the input path.";
  return why + "Use a matching static inspection tool or a supported extracted executable. Do not repeat the same open_binary call.";
}

function unsupportedOperation(name: string, details: Record<string, unknown>, available: ReaAvailability | undefined): string | undefined {
  if (details.operation !== name || typeof details.provider_id !== "string" || !PROVIDER_ID.test(details.provider_id)) return undefined;
  if (details.reason !== "operation is not declared by this provider" && details.reason !== "operation is not declared by this provider set") return undefined;
  const candidates = available?.engines.filter(engine => engine.ready && engine.id !== details.provider_id && engine.operations?.has(name));
  const alternative = candidates?.length
    ? `Ready engines advertising it: ${candidates.map(engine => engine.id).join(", ")}. If one supports this target, use provider_id on open_binary with the same target; switching may discard session edits.`
    : "Use another supported operation; do not retry this provider unchanged.";
  return `${details.provider_id} does not advertise ${name}. ${alternative}`;
}

function ambiguousProvider(error: Record<string, unknown>): string | undefined {
  const details = error.details;
  if (!isRecord(details) || details.selection_reason !== "ambiguous" || !Array.isArray(details.candidate_ids)) return undefined;
  const candidates = [...new Set(details.candidate_ids.filter((id): id is string => typeof id === "string" && PROVIDER_ID.test(id)))];
  if (candidates.length < 2) return undefined;
  return `Multiple analysis engines support this target (${candidates.join(", ")}). Call open_binary again with the same path and options plus provider_id set to the engine you want to use.`;
}

export function reaFailureHint(availability: () => ReaAvailability | undefined): McpFailureHint {
  return (context) => {
    const { tool, output } = context;
    const error = errorOf(output);
    if (typeof error?.retry_class === "string" && (error.retry_class !== "change_first" || error.code !== "invalid_request")) {
      return output;
    }
    if (error?.code === "capability_unavailable" && error.category === "unsupported_provider" && isRecord(error.details)) {
      if (error.retryable === true || (isRecord(error.remediation) && error.remediation.action !== error.message)) return undefined;
      if (tool.toolName !== OPEN_TOOL) return unsupportedOperation(tool.toolName, error.details, availability());
      return error.details.selection_reason === "target_unsupported" ? unsupportedTarget(error.details) : ambiguousProvider(error);
    }
    if (error?.code === "provider_unavailable") return providerFailure(tool.toolName, error);
    if (error?.code === "target_unavailable" && typeof error.message === "string" && error.message.startsWith("No app is open.")) {
      return `${output}\nNo target is open. If the user already named a target, call mcp.clai-rea.${OPEN_TOOL} with its absolute path now, then retry this call.`;
    }
    const invalidInput = error?.code === "invalid_request" && error.category === "invalid_input" &&
      isRecord(error.recovery) && error.recovery.kind === "inspect_input_contract";
    if (!invalidInput && !isArgumentRejection(output)) return undefined;
    const path = outsideSchema(context).find((key) => PATH_KEYS.test(key));
    const marks = availability();
    if (path === undefined || (marks && !marks.open.has(tool.toolName))) {
      return invalidInput ? `${output}\n${argumentHint(tool)}` : undefined;
    }
    return `${output}\n${argumentHint(tool)}\n${tool.toolName} acts on the binary opened by ${OPEN_TOOL} and takes no ${path} argument: call mcp.clai-rea.${OPEN_TOOL} once with {"path": <absolute path>}, then call ${tool.toolName} again without ${path}.`;
  };
}
