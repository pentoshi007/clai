import type { McpToolMetadata } from "../mcp/types.js";
import type { ReaAvailability } from "./availability.js";

export const REA_INDEX_CHARS = 10_000;

const MIN_FAMILY_SIZE = 3;
const MAX_INLINE_ENUM_CHARS = 28;
const SAFE_IDENTIFIER = /^[A-Za-z0-9_.-]{1,64}$/;
const SAFE_LITERAL = /^[A-Za-z0-9_.-]{1,24}$/;
const SHORT_TYPES: Readonly<Record<string, string>> = {
  integer: "int",
  number: "num",
  boolean: "bool",
  array: "arr",
  object: "obj",
};

type IndexedTool = Pick<McpToolMetadata, "toolName" | "inputSchema" | "destructive">;
type IndexMarks = Pick<ReaAvailability, "open" | "deep" | "blocked" | "routes">;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function byName(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function typeSuffix(schema: unknown): string {
  if (!isRecord(schema)) return ":*";
  if (Array.isArray(schema.enum)) {
    const literals = schema.enum.map(String);
    const inline = literals.join("|");
    const plain = schema.enum.every((value) => ["string", "number", "boolean"].includes(typeof value)) &&
      literals.every((literal) => SAFE_LITERAL.test(literal));
    return plain && inline.length <= MAX_INLINE_ENUM_CHARS ? `:${inline}` : ":enum";
  }
  const types = (Array.isArray(schema.type) ? schema.type : [schema.type]).filter(
    (type): type is string => typeof type === "string" && type !== "null",
  );
  if (types.length === 0 || types.some(type => type !== "string" && !Object.hasOwn(SHORT_TYPES, type))) return ":*";
  if (types.length === 1) return types[0] === "string" ? "" : `:${SHORT_TYPES[types[0]!] ?? types[0]}`;
  return `:${types.map((type) => SHORT_TYPES[type] ?? type).join("|")}`;
}

function marks(name: string, available: IndexMarks | undefined): string {
  if (!available) return "";
  const route = available.routes?.get(name);
  return `${available.open.has(name) ? "#" : ""}${available.deep.has(name) ? "^" : ""}${available.blocked.has(name) ? "%" : ""}${route ? `@${route}` : ""}`;
}

type Signature = "options" | "required" | "focused" | "names";

interface Entry {
  readonly name: string;
  readonly args: string;
  readonly flags: string;
}

function entry(tool: IndexedTool, signature: Signature, available: IndexMarks | undefined): Entry {
  const properties = isRecord(tool.inputSchema.properties) ? tool.inputSchema.properties : {};
  const required = Array.isArray(tool.inputSchema.required)
    ? tool.inputSchema.required.filter((name): name is string => typeof name === "string")
    : [];
  const nativeQuery = required.includes("procedure") || required.includes("pattern");
  const show = signature !== "names" && (signature !== "focused" || nativeQuery || tool.toolName === "open_binary");
  const fields = show ? required.map(name => SAFE_IDENTIFIER.test(name) ? `${name}${typeSuffix(properties[name])}` : "*") : [];
  if (nativeQuery && (signature === "options" || signature === "focused")) {
    const optional = Object.keys(properties).filter(name => !required.includes(name) && name !== "detail" && SAFE_IDENTIFIER.test(name));
    for (const name of optional.sort(byName)) fields.push(`?${name}${typeSuffix(properties[name])}`);
  }
  const args = fields.length ? `(${fields.join(",")})` : "";
  const flags = `${tool.destructive ? "!" : ""}${Object.hasOwn(properties, "detail") ? "~" : ""}${marks(tool.toolName, available)}`;
  return { name: tool.toolName, args, flags };
}

function family(name: string): string {
  const separator = name.indexOf("_");
  return separator > 0 ? name.slice(0, separator) : "";
}

function lines(entries: readonly Entry[], shared: boolean): string {
  const groups = new Map<string, Entry[]>();
  for (const item of entries) {
    const key = shared ? item.args : family(item.name);
    const bucket = groups.get(key);
    if (bucket) bucket.push(item);
    else groups.set(key, [item]);
  }
  const full = (item: Entry) => item.name + item.args + item.flags;
  const named: Array<[string, string[]]> = [];
  const rest: string[] = [];
  for (const [key, items] of groups) {
    if (key && items.length >= (shared ? 2 : MIN_FAMILY_SIZE)) {
      named.push([key, items.map(shared ? item => item.name + item.flags : full)]);
    } else {
      rest.push(...items.map(full));
    }
  }
  named.sort((left, right) => right[1].length - left[1].length || byName(left[0], right[0]));
  const output = named.map(([key, items]) => `${key}: ${items.join(" ")}`);
  if (rest.length > 0) output.push(`other: ${rest.sort(byName).join(" ")}`);
  return output.join("\n");
}

function legend(tools: readonly IndexedTool[], available: IndexMarks | undefined): string {
  if (!available) return "";
  const present = (set: ReadonlySet<string>): boolean => tools.some((tool) => set.has(tool.toolName));
  return [
    present(available.open) ? "; # acts on the binary opened by open_binary (open it first, pass no path)" : "",
    present(available.deep) ? "; ^ also needs an analysis engine" : "",
    available.routes?.size ? "; @ids=ready providers declaring this operation (@- none); target support still required" : "",
    present(available.blocked) ? "; % unavailable on this machine (missing prerequisite)" : "",
  ].join("");
}

export function reaToolIndex(
  catalog: readonly IndexedTool[],
  limit = REA_INDEX_CHARS,
  available?: IndexMarks,
): string {
  const tools = catalog.filter((tool) => SAFE_IDENTIFIER.test(tool.toolName))
    .sort((left, right) => byName(left.toolName, right.toolName));
  if (tools.length === 0) return "";
  const prefix = `REA TOOLS (${tools.length}; mcp.call name=mcp.clai-rea.<name>): `;
  const flags = `~ accepts detail; ! changes state or the target${legend(tools, available)}`;
  for (const signature of ["options", "required", "focused"] as const) {
    const lookup = signature === "focused" ? "no signature or complex type: read mcp.tools" : "obj/arr/*/enum: read mcp.tools";
    const header = `${prefix}(x)=required, ?x=optional, strings unless typed; ${lookup}; ${flags}`;
    const entries = tools.map(tool => entry(tool, signature, available));
    const body = lines(entries, false);
    if (header.length + body.length + 1 <= limit) return `${header}\n${body}`;
    if (signature === "required") {
      const grouped = `${prefix}(fields) required, strings unless typed. A leading (fields) applies to the whole line. Check mcp.tools for options and complex types. ${flags}\n${lines(entries, true)}`;
      if (grouped.length <= limit) return grouped;
    }
  }
  const header = `${prefix}names only; read the exact mcp.tools schema before calling; ${flags}`;
  const names = lines(tools.map(tool => entry(tool, "names", available)), false);
  if (header.length + names.length + 1 <= limit) return `${header}\n${names}`;
  const more = '…more tools: use mcp.tools server="clai-rea" without a query';
  const room = limit - header.length - more.length - 2;
  if (room <= 0) return more.length <= limit ? more : "";
  const cut = Math.max(names.lastIndexOf(" ", room), names.lastIndexOf("\n", room));
  return `${header}\n${cut > 0 ? names.slice(0, cut) + " " : ""}${more}`;
}
