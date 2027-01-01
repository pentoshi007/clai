import type { ToolCall } from "../../types.js";
import { FS_READ_OPTION_KEYS, parseFsReadInput } from "../../tools/fs/read-input.js";
import { formatTerminalArgs } from "./terminal-args.js";

export function formatFsReadLineRange(
  args: Record<string, unknown> | undefined,
): string | undefined {
  if (!args) return undefined;
  const startRaw =
    typeof args.startLine === "number"
      ? args.startLine
      : typeof args.offset === "number"
        ? args.offset
        : undefined;
  const endRaw = typeof args.endLine === "number" ? args.endLine : undefined;
  const limitRaw = typeof args.limit === "number" ? args.limit : undefined;
  const start =
    typeof startRaw === "number" && Number.isFinite(startRaw)
      ? Math.max(1, Math.floor(startRaw) || 1)
      : undefined;
  const end =
    typeof endRaw === "number" && Number.isFinite(endRaw)
      ? Math.floor(endRaw)
      : undefined;
  const limit =
    typeof limitRaw === "number" && Number.isFinite(limitRaw) && limitRaw > 0
      ? Math.floor(limitRaw)
      : undefined;

  if (start !== undefined && end !== undefined && end >= start) {
    return start === end ? `${start}` : `${start}–${end}`;
  }
  if (start !== undefined && limit !== undefined) {
    const last = start + limit - 1;
    return start === last ? `${start}` : `${start}–${last}`;
  }
  if (start !== undefined) return `${start}+`;
  if (end !== undefined && end >= 1) return `1–${end}`;
  if (limit !== undefined) return `1–${limit}`;
  return undefined;
}

function formatFsReadOption(key: (typeof FS_READ_OPTION_KEYS)[number], value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return `${key}=${JSON.stringify(value)}`;
  if (typeof value === "number" || typeof value === "boolean") return `${key}=${String(value)}`;
  return undefined;
}

function formatFsReadArgs(args: Record<string, unknown>): string {
  const input = parseFsReadInput(args);
  if (input.ok) {
    if (input.multiple) return JSON.stringify({ files: input.files });
    args = { ...input.files[0]! };
  }
  if (Array.isArray(args.files)) return JSON.stringify(args);
  const path = String(args.path ?? "");
  const range = formatFsReadLineRange(args);
  const lineKeys = new Set(["offset", "limit", "startLine", "endLine"]);
  const options = FS_READ_OPTION_KEYS
    .filter((key) => !lineKeys.has(key))
    .map((key) => formatFsReadOption(key, args[key]))
    .filter((option): option is string => option !== undefined);
  if (!range && options.length === 0) return path;
  if (range && options.length === 0) return `${path}  lines ${range}`;
  const lineOptions = FS_READ_OPTION_KEYS
    .filter((key) => lineKeys.has(key))
    .map((key) => formatFsReadOption(key, args[key]))
    .filter((option): option is string => option !== undefined);
  if (range) lineOptions.push(`lines=${range}`);
  return `${path}\n${[...lineOptions, ...options].join(" · ")}`;
}

function displayText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function subagentTitle(value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "";
  return displayText((value as { title?: unknown }).title);
}

function formatSubagentArgs(call: ToolCall): string | undefined {
  const id = displayText(call.args.id);
  switch (call.name) {
    case "subagent.start": return subagentTitle(call.args);
    case "subagent.start_many": return (Array.isArray(call.args.assignments) ? call.args.assignments : []).map(subagentTitle).filter(Boolean).join(", ");
    case "subagent.list":
    case "orchestration.status": return "";
    case "subagent.wait": {
      const group = Array.isArray(call.args.ids) ? call.args.ids.map(displayText).filter(Boolean).join(", ") : "";
      return id || group || "any child";
    }
    case "subagent.stop":
    case "subagent.pause":
    case "subagent.restart": return id;
    case "subagent.send":
    case "main.send": return displayText(call.args.message);
    case "subagent.integrate": return `${id} ${call.args.action === "discard" ? "discard" : "apply"}`;
    case "subagent.reviewDone": return [id, displayText(call.args.verdict)].filter(Boolean).join(" · ");
    case "subagent.read": return [id, displayText(call.args.view)].filter(Boolean).join(" · ");
    default: return undefined;
  }
}

export function formatToolArgs(call: ToolCall): string {
  const subagentArgs = formatSubagentArgs(call);
  if (subagentArgs !== undefined) return subagentArgs;
  const terminalArgs = formatTerminalArgs(call);
  if (terminalArgs !== undefined) return terminalArgs;
  if (call.name === "shell.exec") return String(call.args.command ?? "");
  if (call.name === "fs.read") return formatFsReadArgs(call.args);
  if (
    call.name === "fs.write" ||
    call.name === "fs.append" ||
    call.name === "fs.edit" ||
    call.name === "fs.replaceLines" ||
    call.name === "fs.delete"
  ) {
    return String(call.args.path ?? "");
  }
  if (call.name === "fs.writeMany") {
    const files = Array.isArray(call.args.files) ? call.args.files : [];
    const names = files
      .map((f) =>
        f && typeof f === "object"
          ? String((f as { path?: unknown }).path ?? "")
          : "",
      )
      .filter(Boolean);
    const preview = names.slice(0, 4).join(", ");
    return `${names.length} file(s)${preview ? `: ${preview}${names.length > 4 ? ", …" : ""}` : ""}`;
  }
  if (call.name === "image.ocr" || call.name === "pdf.read")
    return String(call.args.path ?? "");
  if (call.name === "web.fetch")
    return String(call.args.url ?? "");
  if (call.name === "web.search") return String(call.args.query ?? "");
  if (call.name === "pkg.install") return String(call.args.tool ?? "");
  if (call.name === "tool.batch") {
    const raw = call.args.calls;
    const list = Array.isArray(raw) ? raw : [];
    const names = list
      .map((entry) =>
        entry && typeof entry === "object"
          ? String((entry as { name?: unknown }).name ?? "")
          : "",
      )
      .filter(Boolean);
    if (names.length === 0) return `${list.length || 0} call(s)`;
    const preview = names.slice(0, 4).join(", ");
    return `${names.length} call(s): ${preview}${names.length > 4 ? ", …" : ""}`;
  }
  return JSON.stringify(call.args);
}
