import { parse, type AnyNode } from "acorn";
import type { ToolResult } from "../types.js";
import type { McpRuntime } from "./runtime.js";
import { REA_SERVER } from "../rea/workflow.js";

const MAX_CALLS = 8;
const MAX_INTERMEDIATE = 256_000;
const MAX_ARGUMENTS = 32_000;
const MAX_OUTPUT = 20_000;
const reserved = new Set(["constructor", "prototype", "__proto__"]);
type ReadValue = (results: ReadonlyMap<string, unknown>) => unknown;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function key(node: AnyNode, computed = false): string {
  const value = node.type === "Literal" ? node.value : undefined;
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  const name = !computed && node.type === "Identifier" ? node.name : value;
  if (typeof name !== "string" || reserved.has(name)) throw Error("Expected a literal, non-reserved property.");
  return name;
}

function field(value: unknown, name: string): unknown {
  if (Array.isArray(value) && name === "length") return value.length;
  if (Array.isArray(value) && Object.hasOwn(value, name)) return value[Number(name)];
  if (record(value) && Object.hasOwn(value, name)) return value[name];
  throw Error(`Missing result property ${name}.`);
}

function reference(node: AnyNode, bindings: ReadonlySet<string>): ReadValue {
  const path: string[] = [];
  while (node.type === "MemberExpression" && !node.optional) {
    path.push(key(node.property, node.computed));
    node = node.object;
  }
  if (node.type !== "Identifier" || !bindings.has(node.name)) throw Error("Reference a previous call result only.");
  const binding = node.name;
  path.reverse();
  return results => path.reduce<unknown>(field, results.get(binding));
}

function projection(node: AnyNode, bindings: ReadonlySet<string>): ReadValue {
  if (node.type !== "CallExpression") return reference(node, bindings);
  const [source, property] = node.arguments;
  if (node.callee.type !== "Identifier" || node.callee.name !== "pluck" || node.optional ||
      node.arguments.length !== 2 || !source || !property) throw Error("Only pluck(rows, 'field') is allowed here.");
  const read = reference(source, bindings);
  const name = key(property, true);
  return results => {
    const rows = read(results);
    if (!Array.isArray(rows)) throw Error("pluck needs an array.");
    return rows.map((row: unknown) => field(row, name));
  };
}

function expression(node: AnyNode, bindings: ReadonlySet<string>): ReadValue {
  let remaining = MAX_INTERMEDIATE;
  function compile(part: AnyNode | null, depth: number): ReadValue {
    if (!part || depth > 12) throw Error("Use shallow JSON objects and arrays.");
    if (part.type === "Literal") {
      const value = part.value;
      if (value === null || typeof value === "boolean" || typeof value === "string" || Number.isFinite(value)) return () => value;
      throw Error("Use JSON literals only.");
    }
    if (part.type === "ObjectExpression") {
      const fields = part.properties.map(property => {
        if (property.type !== "Property" || property.kind !== "init" || property.computed) throw Error("Use plain properties.");
        return { name: key(property.key), read: compile(property.value, depth + 1) };
      });
      return results => Object.fromEntries(fields.map(({ name, read }) => [name, read(results)]));
    }
    if (part.type === "ArrayExpression") {
      const items = part.elements.map(item => compile(item, depth + 1));
      return results => items.map(read => read(results));
    }
    const read = projection(part, bindings);
    return results => {
      const value = read(results);
      remaining -= JSON.stringify(value).length;
      if (remaining < 0) throw Error("Result references too large. Select fewer fields.");
      return value;
    };
  }
  return compile(node, 0);
}

function assignment(node: AnyNode, bindings: Set<string>) {
  if (node.type !== "VariableDeclaration" || node.kind !== "const" || node.declarations.length !== 1) {
    throw Error("Use one const binding per call.");
  }
  const declaration = node.declarations[0];
  if (declaration?.id.type !== "Identifier" || bindings.has(declaration.id.name)) throw Error("Use a unique result name.");
  const { name, args } = invocation(declaration.init);
  const read = expression(args, bindings);
  bindings.add(declaration.id.name);
  return { binding: declaration.id.name, name, read };
}

function invocation(init: AnyNode | null | undefined) {
  const call = init?.type === "AwaitExpression" ? init.argument : init;
  if (call?.type !== "CallExpression" || call.callee.type !== "Identifier" || call.callee.name !== "call" || call.optional) {
    throw Error("Use const x = await call('mcp.server.tool', {...});");
  }
  const [target, args] = call.arguments;
  if (call.arguments.length !== 2 || target?.type !== "Literal" || typeof target.value !== "string" || args?.type !== "ObjectExpression") {
    throw Error("call needs a literal MCP name and argument object.");
  }
  return { name: target.value, args };
}

function program(code: unknown) {
  if (typeof code !== "string" || code.length > 8000) throw Error("Provide code of at most 8000 characters.");
  const { body } = parse(code, { ecmaVersion: 2022, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true });
  const last = body.pop();
  if (last?.type !== "ReturnStatement" || !last.argument) throw Error("End with return followed by a projection.");
  if (!body.length || body.length > MAX_CALLS) throw Error(`Use 1–${MAX_CALLS} calls.`);
  const bindings = new Set<string>();
  const steps = body.map(statement => assignment(statement, bindings));
  return { steps, output: expression(last.argument, bindings) };
}

function parseResult(output: string): unknown {
  if (output.length > MAX_INTERMEDIATE) throw Error("Intermediate result too large. Limit the upstream query.");
  try {
    return JSON.parse(output);
  } catch {
    const last = output.slice(output.lastIndexOf("\n") + 1);
    if (last.startsWith("{")) {
      try { return JSON.parse(last); } catch { return output; }
    }
    return output;
  }
}

type McpReadCallHost = Pick<McpRuntime, "currentTool" | "callTool">;

function readTarget(mcp: McpReadCallHost, name: string) {
  const tool = mcp.currentTool(name);
  if (!tool?.readOnly || tool.destructive || tool.serverName === REA_SERVER) {
    throw Error(`Expected an active, unchanged read-only MCP tool: ${name}. Use mcp.call for other tools.`);
  }
  return tool;
}

export async function executeMcpCode(mcp: McpReadCallHost, code: unknown, signal?: AbortSignal): Promise<ToolResult> {
  const deadline = AbortSignal.timeout(90_000);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    const { steps, output } = program(code);
    const targets = steps.map(step => readTarget(mcp, step.name));
    if (new Set(targets.map(target => target.serverName)).size !== 1) throw Error("Use one server per program.");
    const results = new Map<string, unknown>();
    for (const [index, { binding, name, read }] of steps.entries()) {
      stop.throwIfAborted();
      if (readTarget(mcp, name) !== targets[index]) throw Error("MCP selection changed; start a new program.");
      const args = read(results);
      if (!record(args) || JSON.stringify(args).length > MAX_ARGUMENTS) throw Error(`Invalid or oversized arguments for ${name}.`);
      const result = await mcp.callTool(name, args, { signal: stop });
      stop.throwIfAborted();
      if (!result.ok) return { ...result, output: `${binding} (${name}) failed: ${result.output.slice(0, 1200)}` };
      results.set(binding, parseResult(result.output));
    }
    const text = JSON.stringify(output(results));
    if (text.length > MAX_OUTPUT) throw Error("Return fewer fields (20000 characters maximum).");
    return { ok: true, output: text, exitCode: 0, mcpTools: steps.map(step => step.name) };
  } catch (error) {
    return programFailure(error, deadline, signal);
  }
}

function programFailure(error: unknown, deadline: AbortSignal, signal?: AbortSignal): ToolResult {
  if (signal?.aborted) return { ok: false, output: "MCP program cancelled.", exitCode: 130 };
  if (deadline.aborted) return { ok: false, output: "MCP program timed out.", exitCode: 124 };
  return { ok: false, output: error instanceof Error ? error.message : "Invalid MCP program.", exitCode: 1 };
}
