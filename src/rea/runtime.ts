import { createHash } from "node:crypto";
import { join } from "node:path";
import type { McpRuntime } from "../mcp/runtime.js";
import { parseReaAvailability, readyEngines, type ReaAvailability } from "./availability.js";
import { reaConnection, reaTools } from "./connection.js";
import { engineEnvironment, readEngineSettings } from "./engines.js";
import { reaFailureHint } from "./hints.js";
import type { McpServerDefinition, McpSnapshot } from "../mcp/types.js";
import type { ToolResult } from "../types.js";
import { detectRea, reaMaintenance, reaRoot, runReaMaintenance } from "./install.js";
import { reaMemoryOptions } from "./memory.js";
import { reaEnvironment } from "./node.js";
import { reaStartupEnvironment } from "./timeouts.js";
import type { ReaInstallation, ReaInstallOptions, ReaStatus } from "./types.js";
import { REA_ENABLE_CALL, REA_SERVER, REA_SETUP_CALL, reaWorkflowContext } from "./workflow.js";

export const REA_ACTIONS = ["status", "install", "setup", "update", "enable", "disable", "reconnect", "guide"] as const;
export type ReaAction = typeof REA_ACTIONS[number];
type ConnectionAction = "enable" | "disable" | "reconnect" | "setup";
const transitions = new WeakMap<McpRuntime, { action: ConnectionAction; pending: Promise<ToolResult> }>();
const running = new WeakMap<McpRuntime, ReaInstallation>();
const PROBE_TIMEOUT_MS = 30_000;
const availabilities = new WeakMap<McpRuntime, Promise<ReaAvailability | undefined>>();
const resolved = new WeakMap<McpRuntime, ReaAvailability | undefined>();
const workflows = new WeakMap<McpRuntime, {
  tools: McpSnapshot["tools"];
  installation: ReaInstallation | undefined;
  availability: ReaAvailability | undefined;
  text: string;
}>();
const result = (ok: boolean, output: string): ToolResult => ({ ok, output, exitCode: ok ? 0 : 1 });

export function reaAvailability(runtime: McpRuntime): ReaAvailability | undefined {
  return resolved.get(runtime);
}

async function probeAvailability(runtime: McpRuntime, signal: AbortSignal | undefined): Promise<ReaAvailability | undefined> {
  try {
    const name = `mcp.${REA_SERVER}.binary_session`;
    const detail = runtime.getTool(name)?.inputSchema.properties.detail;
    const complete = typeof detail === "object" && detail !== null && "enum" in detail && Array.isArray(detail.enum) && detail.enum.includes("complete");
    const session = await runtime.callTool(name, complete ? { detail: "complete" } : {}, { timeoutMs: PROBE_TIMEOUT_MS, ...(signal ? { signal } : {}) });
    return session.ok ? parseReaAvailability(session.output) : undefined;
  } catch {
    return undefined;
  }
}

function ensureAvailability(runtime: McpRuntime, signal: AbortSignal | undefined): Promise<ReaAvailability | undefined> {
  const existing = availabilities.get(runtime);
  if (existing) return existing;
  runtime.setFailureHint(REA_SERVER, reaFailureHint(() => resolved.get(runtime)));
  const pending: Promise<ReaAvailability | undefined> = probeAvailability(runtime, signal).then((found) => {
    if (availabilities.get(runtime) !== pending) return found;
    if (found === undefined && signal?.aborted) {
      availabilities.delete(runtime);
      return found;
    }
    resolved.set(runtime, found);
    return found;
  });
  availabilities.set(runtime, pending);
  return pending;
}

function forgetAvailability(runtime: McpRuntime): void {
  availabilities.delete(runtime);
  resolved.delete(runtime);
  workflows.delete(runtime);
  runtime.setFailureHint(REA_SERVER, undefined);
}

function connectedWorkflow(runtime: McpRuntime, availability = resolved.get(runtime)): string {
  const { tools } = runtime.getState().snapshot;
  const installation = running.get(runtime);
  const previous = workflows.get(runtime);
  if (previous?.tools === tools && previous.installation === installation && previous.availability === availability) return previous.text;
  const text = reaWorkflowContext(installation, reaTools(runtime), availability);
  workflows.set(runtime, { tools, installation, availability, text });
  return text;
}

export function reaServerDefinition(installation: ReaInstallation, root = reaRoot(), engines: Readonly<Record<string, string>> = {}): McpServerDefinition {
  const env = reaEnvironment(installation.node);
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const launchEnv = { ...env, ...engines };
  const { nodeArgs, engineEnv } = reaMemoryOptions(launchEnv);
  const config = {
    transport: "stdio" as const, command: installation.node, args: [...nodeArgs, installation.entry, "mcp"],
    env: {
      [pathKey]: env[pathKey] ?? "", NODE_OPTIONS: "", NODE_PATH: "", ...engines, ...engineEnv,
      ...reaStartupEnvironment(launchEnv),
    },
    connectTimeoutMs: 60_000,
    timeoutMs: 0,
  };
  return {
    name: REA_SERVER, config, disabled: false, toolSelection: "all",
    source: { kind: "clai-user", path: join(root, "current.json"), rank: 0 },
    signature: createHash("sha256").update(JSON.stringify(config)).digest("hex"), secretValues: [],
  };
}

const UNMANAGED = `MCP server name "${REA_SERVER}" is already configured outside the managed REA integration. Rename that registration; it was not changed or stopped.`;

export function canManageRea(snapshot: McpSnapshot, root?: string): boolean {
  const existing = snapshot.statuses.find((entry) => entry.name === REA_SERVER);
  return existing
    ? existing.source.path === join(root ?? reaRoot(), "current.json")
    : !snapshot.invalid.some((entry) => entry.name === REA_SERVER);
}

function unavailable(status: Exclude<ReaStatus, { state: "ready" }>): string {
  return status.state === "broken"
    ? `REA needs repair: ${status.reason}. Use /rea setup or call ${REA_SETUP_CALL} with normal approval.`
    : `REA is not installed. Use /rea setup or call ${REA_SETUP_CALL} with normal approval to install about 250 MB and connect REA.`;
}

function select(runtime: McpRuntime): void {
  if (reaConnection(runtime).selected) return;
  const { selection } = runtime.getState();
  if (selection.mode === "all") runtime.selectAll();
  else runtime.selectServers([...new Set([...(selection.mode === "servers" ? selection.serverNames : []), REA_SERVER])]);
}

async function enable(runtime: McpRuntime, reconnect: boolean, options: ReaInstallOptions): Promise<ToolResult> {
  const active = runtime.getState().snapshot.statuses.find((server) => server.name === REA_SERVER);
  if (active?.status === "ready" && !reconnect) {
    select(runtime);
    const known = await ensureAvailability(runtime, options.signal);
    return result(true, `REA is already connected as ${REA_SERVER} (${active.toolCount} tools); reuse the current analysis.\n${connectedWorkflow(runtime, known)}`);
  }
  const status = await detectRea(options.root);
  if (status.state !== "ready") return result(false, unavailable(status));
  if (reconnect && active) {
    await runtime.stopServer(REA_SERVER);
    running.delete(runtime);
  }
  forgetAvailability(runtime);
  options.signal?.throwIfAborted();
  const engines = engineEnvironment(await readEngineSettings(options.root));
  const state = await runtime.registerSessionServer(reaServerDefinition(status.installation, options.root, engines));
  const server = state.snapshot.statuses.find((entry) => entry.name === REA_SERVER);
  if (server?.status !== "ready") {
    return result(false, `REA did not connect: ${server?.detail ?? server?.status ?? state.error ?? "no server reported"}. Inspect this launch error; /rea reconnect retries the connection without reinstalling or changing other agents.`);
  }
  running.set(runtime, status.installation);
  select(runtime);
  const known = await ensureAvailability(runtime, options.signal);
  return result(true, `REA ${status.installation.version} connected as ${REA_SERVER} (${server.toolCount} tools); callable now via mcp.call.\n${connectedWorkflow(runtime, known)}`);
}

function untilAborted<T>(operation: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return operation;
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export async function reaMentionContext(runtime: McpRuntime, options: ReaInstallOptions = {}): Promise<string> {
  options.signal?.throwIfAborted();
  if (!canManageRea(runtime.getState().snapshot, options.root)) return `REA WORKFLOW\n${UNMANAGED}`;
  const connected = await untilAborted(manageRea(runtime, "enable", options), options.signal);
  options.signal?.throwIfAborted();
  if (!connected.ok) return `REA WORKFLOW\n${connected.output}`;
  return connectedWorkflow(runtime);
}

async function changeConnection(runtime: McpRuntime, action: ConnectionAction, options: ReaInstallOptions): Promise<ToolResult> {
  options.signal?.throwIfAborted();
  if (!canManageRea(runtime.getState().snapshot, options.root)) return result(false, UNMANAGED);
  if (action === "disable") {
    if (reaConnection(runtime).server) {
      const state = await runtime.stopServer(REA_SERVER);
      if (state.error) return result(false, `REA did not stop: ${state.error}`);
    }
    running.delete(runtime);
    forgetAvailability(runtime);
    return result(true, "REA disabled and its managed server stopped for this session. Other MCP servers and installed files are unchanged.");
  }
  if (action === "setup") {
    const installed = await runReaMaintenance("install", options);
    if (!installed.ok) return result(false, `REA setup failed: ${installed.reason}. Previous installations were not replaced.`);
    if (!canManageRea(runtime.getState().snapshot, options.root)) return result(false, UNMANAGED);
  }
  return enable(runtime, action === "reconnect", options);
}

function scheduleConnection(runtime: McpRuntime, action: ConnectionAction, options: ReaInstallOptions): Promise<ToolResult> {
  const previous = transitions.get(runtime);
  if (previous && (action === previous.action || (action === "enable" && previous.action !== "disable"))) {
    if (!canManageRea(runtime.getState().snapshot, options.root)) return Promise.resolve(result(false, UNMANAGED));
    return previous.pending;
  }
  const run = () => changeConnection(runtime, action, options);
  const pending = (previous ? previous.pending.then(run, run) : run()).finally(() => {
    if (transitions.get(runtime)?.pending === pending) transitions.delete(runtime);
  });
  transitions.set(runtime, { action, pending });
  return pending;
}

export async function manageRea(runtime: McpRuntime, action: string, options: ReaInstallOptions = {}): Promise<ToolResult> {
  try {
    options.signal?.throwIfAborted();
    if (action === "enable" || action === "setup" || action === "reconnect" || action === "disable") {
      return await scheduleConnection(runtime, action, options);
    }
    if (action === "status") {
      const status = await detectRea(options.root);
      const { server, selected } = reaConnection(runtime);
      const maintenance = reaMaintenance();
      const installation = status.state === "ready" ? `REA ${status.installation.version} installed` : status.state === "broken" ? `REA needs repair: ${status.reason}` : "REA not installed; /rea install bootstraps it without npm/npx";
      const known = resolved.get(runtime);
      const engine = known && known.engines.length > 0 ? ` · ${readyEngines(known).length > 0 ? `engine ready: ${readyEngines(known).map((entry) => entry.id).join(", ")}` : "no analysis engine ready: ask the user to run /rea engines"}` : "";
      return result(true, `${installation} · ${selected ? "enabled" : "inactive"}${server ? ` · ${server.status} (${server.toolCount} tools)${server.detail ? `: ${server.detail}` : ""}` : " · not started (lazy)"}${engine}${maintenance ? ` · ${maintenance.action} in progress` : ""}`);
    }
    if (action === "guide") {
      if (reaConnection(runtime).server?.status === "ready") {
        return result(true, reaWorkflowContext(running.get(runtime), reaTools(runtime), resolved.get(runtime), true));
      }
      const status = await detectRea(options.root);
      return result(true, `${reaWorkflowContext(status.state === "ready" ? status.installation : undefined)}\nThe live REA TOOLS index is available after activation.`);
    }
    if (action !== "install" && action !== "update") return result(false, `Unknown REA action. Choose: ${REA_ACTIONS.join(", ")}.`);
    const installed = await runReaMaintenance(action, options);
    if (!installed.ok) return result(false, `REA ${action} failed: ${installed.reason}. Previous installations were not replaced.`);
    const active = runtime.getState().snapshot.statuses.some((server) => server.name === REA_SERVER && server.status === "ready");
    return result(true, `REA ${installed.installation.version} ${installed.changed ? action === "update" ? "updated" : "installed" : action === "update" ? "is already the latest" : "is already installed"}. ${active ? "Existing analysis stays on its current version; use /rea reconnect when safe to switch." : `Use /rea use or call ${REA_ENABLE_CALL} to start it.`} No other agent configuration was changed.`);
  } catch (error) {
    return result(false, `REA ${action} failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
