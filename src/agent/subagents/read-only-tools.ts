import { isAbsolute, resolve } from "node:path";
import { isSkillDocumentPath } from "../../skills/registry.js";
import { workerInspectionCommand } from "./inspection.js";
import { checkChildEngagement, NO_ENGAGEMENT, withEngagementNote, type ChildEngagement } from "./child-engagement.js";
import { TOOL_DEFINITIONS } from "../../tools/definitions.js";
import type { ToolRunOptions } from "../../tools/tool-types.js";
import type { ToolCall, ToolDefinition, ToolResult } from "../../types.js";
import { FS_READ_OPTION_KEYS, MAX_FS_READ_FILES, parseFsReadInput } from "../../tools/fs/read-input.js";
import { boundFsReadOutput, isFsReadMultiOutput, skillReadOutput } from "../../tools/fs/read-sections.js";

export const TOOL_OUTPUT_LIMIT = 12_000;

const fetchFields = ["url", "maxBytes", "timeoutMs", "responseMode", "responsePart", "topLines", "bottomLines", "maxOutputBytes"];

const fields: Record<string, readonly string[]> = {
  "fs.read": ["path", ...FS_READ_OPTION_KEYS, "files"],
  "web.search": ["query", "maxResults", "timeoutMs"],
  "web.fetch": fetchFields,
  "pdf.read": ["path", "firstPage", "lastPage", "maxPages", "maxChars"],
  "image.view": ["path", "paths"],
  "image.ocr": ["path", "lang", "psm", "preprocess"],
  "skill.load": ["name"],
  "skill.list": ["query"],
  "shell.exec": ["command", "cwd", "timeoutMs"],
};

const descriptions: Record<string, string> = {
  "fs.read": `Read one text file/directory: {"path":"src/app.ts","offset":1,"limit":80}. Optional 1–${MAX_FS_READ_FILES} necessary known files: {"files":[{"path":"src/app.ts","limit":80},{"path":"src/config.ts","pattern":"export","context":2}]}. Use exactly one of path or files; omit unused fields, including empty strings, arrays, or nulls. Filters belong directly inside each file entry in files mode. Lines are 1-indexed; pattern is a non-empty JS regex. Follow each file’s status and hasMore/clipping; retry only needed failed/unfinished reads. Use a single path when sufficient.`,
  "web.search": "Search the web for current information.",
  "web.fetch": "Fetch a public URL as readable text.",
  "pdf.read": "Extract text from a PDF with bounded paging.",
  "image.view": "View image bytes for a file.",
  "image.ocr": "OCR text from an image file.",
  "skill.load": "Read one skill's instructions.",
  "skill.list": "List installed skills.",
  "shell.exec": "Foreground inspection only: rg, grep, ls, file reads, read-only git and simple pipelines. Use cwd and quote globs. No scripts, mutations or dynamic commands.",
};

export const READ_ONLY_TOOL_NAMES = new Set(Object.keys(fields));

export function isSubagentBlockedTool(name: string): boolean {
  return !READ_ONLY_TOOL_NAMES.has(name);
}

function withoutSchemaDescriptions(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(withoutSchemaDescriptions);
  if (!schema || typeof schema !== "object") return schema;
  return Object.fromEntries(Object.entries(schema)
    .filter(([key]) => key !== "description")
    .map(([key, value]) => [key, withoutSchemaDescriptions(value)]));
}

export const READ_ONLY_TOOLS: ToolDefinition[] = TOOL_DEFINITIONS
  .filter((tool) => Object.hasOwn(fields, tool.name))
  .map((tool) => ({
    ...tool,
    description: descriptions[tool.name] ?? tool.description,
    parameters: {
      ...tool.parameters,
      properties: Object.fromEntries(Object.entries(tool.parameters.properties)
        .filter(([key]) => fields[tool.name]!.includes(key))
        .map(([key, schema]) => {
          if (tool.name === "fs.read") return [key, withoutSchemaDescriptions(schema)];
          const { description: _dropped, ...rest } = schema as Record<string, unknown>;
          return [key, rest];
        })),
      additionalProperties: false,
    },
  }));

export function boundedOutput(text: string): string {
  if (isFsReadMultiOutput(text)) return boundFsReadOutput(text, TOOL_OUTPUT_LIMIT);
  const suffix = "\n[Output truncated; narrow the query or page the file. Coverage is incomplete.]";
  return text.length > TOOL_OUTPUT_LIMIT
    ? text.slice(0, TOOL_OUTPUT_LIMIT - suffix.length) + suffix
    : text;
}

export function workerToolResult(name: string, result: ToolResult): ToolResult {
  if (name === "skill.load" || result.skillDocument) return result;
  return { ...result, output: boundedOutput(result.output) };
}

export function formatWorkerOutput(name: string, result: ToolResult, allowance: number): Pick<ToolResult, "ok" | "output"> {
  const multiple = name === "fs.read" && isFsReadMultiOutput(result.output);
  const prefix = result.ok ? "Success:" : "Error:";
  const text = `${prefix}${multiple ? "\n" : " "}${skillReadOutput(result, TOOL_OUTPUT_LIMIT)}`;
  const instructions = name === "skill.load" || result.skillDocument;
  const output = instructions ? text : boundedOutput(text);
  if (output.length <= allowance) return { ok: result.ok, output };
  if (instructions) {
    return { ok: false, output: "Error: Not enough context for the complete skill. No instructions loaded." };
  }
  const clipped = multiple ? boundFsReadOutput(output, allowance)
    : `${output.slice(0, allowance)}\n[Evidence truncated to reserve report context; coverage is incomplete.]`;
  return { ok: result.ok, output: clipped };
}

export async function confinedPath(root: string, value: unknown = "."): Promise<string> {
  const p = typeof value === "string" && value.trim() ? value.trim() : ".";
  return isAbsolute(p) ? resolve(p) : resolve(root, p);
}

function prepareFsRead(root: string, args: Record<string, unknown>): Record<string, unknown> {
  const input = parseFsReadInput(args);
  if (!input.ok) return args;
  const files = input.files.map(file => {
    const path = resolve(root, file.path);
    if (isSkillDocumentPath(path) && Object.keys(file).length === 1) return { path };
    const maxBytes = Math.min(file.maxBytes ?? TOOL_OUTPUT_LIMIT, TOOL_OUTPUT_LIMIT);
    const safe = { ...file, path, maxBytes };
    if (file.limit !== undefined) safe.limit = Math.min(file.limit, 300);
    return safe;
  });
  return input.multiple ? { files } : files[0]!;
}

function prepareShellExec(root: string, args: Record<string, unknown>): Record<string, unknown> {
  const raw = typeof args.command === "string" ? args.command.trim() : "";
  if (!raw) throw new Error("Invalid command");
  const rawCwd = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : "";
  const cwd = rawCwd ? (isAbsolute(rawCwd) ? resolve(rawCwd) : resolve(root, rawCwd)) : root;
  const timeoutMs = typeof args.timeoutMs === "number" && args.timeoutMs > 0
    ? Math.min(args.timeoutMs, 60_000)
    : 30_000;
  return { ...args, command: raw, cwd, timeoutMs };
}

export async function prepareReadOnlyCall(root: string, call: ToolCall): Promise<ToolCall> {
  if (!READ_ONLY_TOOL_NAMES.has(call.name)) {
    throw new Error(`Tool denied: ${call.name}`);
  }
  const allowed = fields[call.name]!;
  const args = Object.fromEntries(Object.entries(call.args ?? {}).filter(([key]) => allowed.includes(key)));
  switch (call.name) {
    case "fs.read": return { name: call.name, args: prepareFsRead(root, args) };
    case "shell.exec": return { name: call.name, args: prepareShellExec(root, args) };
    default: {
      if (typeof args.path === "string" && args.path.trim()) {
        args.path = isAbsolute(args.path) ? resolve(args.path) : resolve(root, args.path);
      }
      if (Array.isArray(args.paths)) {
        args.paths = args.paths.map((p) => typeof p === "string" && p.trim() ? (isAbsolute(p) ? resolve(p) : resolve(root, p)) : p);
      }
      return { name: call.name, args };
    }
  }
}

export type ReadOnlyRegistry = (call: ToolCall, options: ToolRunOptions) => Promise<ToolResult>;

function inspectionCall(call: ToolCall): ToolCall {
  if (call.name !== "shell.exec") return call;
  const command = workerInspectionCommand(call);
  if (command === undefined) {
    throw new Error("Research is read-only. Use a simple inspection command with quoted globs or fs.read; no scripts or writes.");
  }
  return { name: call.name, args: { ...call.args, command } };
}

export async function executeReadOnlyCall(
  root: string,
  call: ToolCall,
  execute: ReadOnlyRegistry,
  options: ToolRunOptions,
  engagement?: ChildEngagement,
): Promise<ToolResult> {
  options.signal?.throwIfAborted();
  const safe = inspectionCall(await prepareReadOnlyCall(root, call));
  const clearance = engagement ? await checkChildEngagement(safe, engagement) : NO_ENGAGEMENT;
  try {
    options.signal?.throwIfAborted();
    const result = await execute(safe, options);
    options.signal?.throwIfAborted();
    return withEngagementNote(workerToolResult(call.name, result), clearance);
  } finally {
    clearance.release();
  }
}
