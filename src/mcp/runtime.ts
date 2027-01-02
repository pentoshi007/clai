import { resolve } from "node:path";
import {
  fromWireName,
  registerWireName,
  registeredCanonicalForWire,
} from "../llm/tool-protocol.js";
import { inputIssue } from "./input-contract.js";
import { canManageRea, manageRea, reaAvailability } from "../rea/runtime.js";
import { REA_ENABLE_CALL, REA_SERVER, reaActivationHint } from "../rea/workflow.js";
import type { RiskDecision } from "../safety/classifier.js";
import type { Mode, ToolDefinition, ToolResult } from "../types.js";
import { argumentHint, isArgumentRejection, type McpFailureHint } from "./argument-hint.js";
import { redactSecrets, serverChoices } from "./format.js";
import { coerceArgumentsForSchema } from "./coerce.js";
import { writeProjectMcpServer } from "./config-file.js";
import { KNOWN_MCP_SERVERS, knownMcpServer, planKnownMcpInstall } from "./known-servers.js";
import { McpManager, type McpManagerOptions } from "./manager.js";
import { catalogSignature, toolCatalogPage, type McpToolQuery } from "./catalog.js";
import { definitionFor, inactiveGuidance, renderPromptCatalog, safetyTag, type McpPromptCatalog, type McpPromptOptions } from "./prompt-catalog.js";
import { searchTools } from "./tool-search.js";
import { withPrerequisites } from "./discovery-policy.js";
import { hasMcpMentionSyntax, mcpMentionNames } from "./mentions.js";
import { compactDescription } from "./schema-compact.js";
import { registerExternalToolDispatcher } from "../tools/external-tools.js";
import { isClientOwnedToolName } from "../tools/registry.js";
import { McpTransportError } from "./transport.js";
import { sanitizeDisplayText } from "../ui-core/rendering/sanitize-display.js";
import type { OAuthConsentInfo } from "./auth/provider.js";
import type { McpSignInNeed } from "./auth/sign-in-error.js";
import type { McpNormalizedResult, McpRequestOptions, McpServerDefinition, McpSnapshot, McpToolMetadata } from "./types.js";

export type McpRuntimeSelection =
  | { readonly mode: "all" }
  | { readonly mode: "off" }
  | { readonly mode: "servers"; readonly serverNames: readonly string[] };

export type McpBaseSelection = McpRuntimeSelection;

export interface McpRuntimeState {
  readonly snapshot: McpSnapshot;
  readonly selection: McpRuntimeSelection;
  readonly refreshing: boolean;
  readonly activeToolCount: number;
  readonly catalogSignature: string;
  readonly error?: string | undefined;
}

export type McpLoginResult = ToolResult & { readonly signInNeed?: McpSignInNeed | undefined };

export interface McpRuntimeOptions {
  readonly manager?: McpManager | undefined;
  readonly managerOptions?: McpManagerOptions | undefined;
  readonly openBrowser?: ((url: string) => Promise<void>) | undefined;
  readonly requestOAuthConsent?: ((info: OAuthConsentInfo) => Promise<boolean>) | undefined;
  readonly oauthInteractive?: boolean | undefined;
  readonly onDeviceAuthorization?: McpManagerOptions["onDeviceAuthorization"];
  readonly onAuthorizationUrl?: McpManagerOptions["onAuthorizationUrl"];
  readonly readCallbackUrl?: McpManagerOptions["readCallbackUrl"];
  readonly requestElicitation?: McpManagerOptions["requestElicitation"];
}

function resolveManagerOptions(options: McpRuntimeOptions): McpManagerOptions | undefined {
  const base = options.managerOptions;
  const extra: McpManagerOptions = {
    ...(options.openBrowser ? { openBrowser: options.openBrowser } : {}),
    ...(options.requestOAuthConsent ? { requestOAuthConsent: options.requestOAuthConsent } : {}),
    ...(options.oauthInteractive !== undefined
      ? { oauthInteractive: options.oauthInteractive }
      : {}),
    ...(options.onDeviceAuthorization
      ? { onDeviceAuthorization: options.onDeviceAuthorization }
      : {}),
    ...(options.onAuthorizationUrl ? { onAuthorizationUrl: options.onAuthorizationUrl } : {}),
    ...(options.readCallbackUrl ? { readCallbackUrl: options.readCallbackUrl } : {}),
    ...(options.requestElicitation ? { requestElicitation: options.requestElicitation } : {}),
  };
  if (Object.keys(extra).length === 0) return base;
  return { ...(base ?? {}), ...extra };
}

function emptySnapshot(): McpSnapshot {
  return Object.freeze({
    createdAt: 0,
    statuses: Object.freeze([]),
    tools: Object.freeze([]),
    toolsByCanonicalName: new Map(),
    toolsByWireName: new Map(),
    shadowed: Object.freeze([]),
    invalid: Object.freeze([]),
  });
}

export function serverSelected(selection: McpRuntimeSelection, name: string): boolean {
  return selection.mode === "all" || (selection.mode === "servers" && selection.serverNames.includes(name));
}

export function selectsAllMcpServers(target: string | readonly string[] | undefined): boolean {
  return target === undefined || target === "all" || (typeof target === "string" && target.trim() === "");
}

export function activeTools(snapshot: McpSnapshot, selection: McpRuntimeSelection): McpToolMetadata[] {
  if (selection.mode === "off") return [];
  return snapshot.tools
    .filter((tool) => serverSelected(selection, tool.serverName))
    .filter((tool) => registeredCanonicalForWire(tool.wireName) === tool.canonicalName)
    .sort((a, b) => a.canonicalName.localeCompare(b.canonicalName));
}

export function errorText(error: unknown): string {
  if (error instanceof McpTransportError) return `${error.kind}: ${error.message}`;
  if (error instanceof Error) return error.message;
  return String(error);
}

function sameSelection(left: McpRuntimeSelection, right: McpRuntimeSelection): boolean {
  if (left.mode !== right.mode) return false;
  if (left.mode !== "servers" || right.mode !== "servers") return true;
  return (
    left.serverNames.length === right.serverNames.length &&
    left.serverNames.every((name, index) => right.serverNames[index] === name)
  );
}

function sameToolContract(left: McpToolMetadata, right: McpToolMetadata): boolean {
  if (left === right) return true;
  return (
    left.readOnly === right.readOnly &&
    left.idempotent === right.idempotent &&
    left.destructive === right.destructive &&
    left.openWorld === right.openWorld &&
    JSON.stringify(left.inputSchema) === JSON.stringify(right.inputSchema)
  );
}

export function mcpSelectionLabel(selection: McpRuntimeSelection): string {
  if (selection.mode === "all") return "all live servers";
  if (selection.mode === "off") return "off";
  return selection.serverNames.length === 1
    ? `server ${selection.serverNames[0]}`
    : `servers ${selection.serverNames.join(", ")}`;
}

export interface McpView {
  readonly snapshot: McpSnapshot;
  readonly selection: McpRuntimeSelection;
}

export interface McpAgentMode {
  readonly askMode?: boolean;
  readonly planMode?: boolean;
  readonly readOnlyTargets?: boolean;
}

interface McpLeaseView {
  snapshot: McpSnapshot;
  selection: McpRuntimeSelection;
  explicitSelection?: boolean;
}

export interface McpTurnLease {
  release(): void;
}

function foldToolName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function fallbackToolMetadata(tools: readonly McpToolMetadata[], folded: readonly string[]): McpToolMetadata | undefined {
  const exact = tools.filter(
    (tool) => folded.includes(foldToolName(tool.canonicalName)) || folded.includes(foldToolName(tool.wireName)),
  );
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return undefined;
  const bare = tools.filter((tool) => folded.some((value) => bareSpellings(tool).includes(value)));
  return bare.length === 1 ? bare[0] : undefined;
}

function resolveToolMetadata(view: McpView, name: string, mapped: string): McpToolMetadata | undefined {
  const direct =
    view.snapshot.toolsByCanonicalName.get(mapped) ??
    view.snapshot.toolsByCanonicalName.get(name) ??
    view.snapshot.toolsByWireName.get(name) ??
    view.snapshot.toolsByWireName.get(mapped);
  if (direct) return direct;
  if (isClientOwnedToolName(name) || isClientOwnedToolName(mapped)) return undefined;
  const folded = [foldToolName(name), foldToolName(mapped)].filter((value) => value.length > 0);
  return folded.length === 0 ? undefined : fallbackToolMetadata(view.snapshot.tools, folded);
}

function bareSpellings(tool: McpToolMetadata): string[] {
  return [foldToolName(`${tool.serverName}.${tool.toolName}`), foldToolName(tool.toolName)];
}

const ENABLED_TOOL_PREVIEW = 8;

function widenSelection(
  pinned: McpRuntimeSelection,
  next: McpRuntimeSelection,
): McpRuntimeSelection {
  if (pinned.mode === "all" || next.mode === "all") return { mode: "all" };
  if (pinned.mode === "off") return next;
  if (next.mode === "off") return pinned;
  return {
    mode: "servers",
    serverNames: [...new Set([...pinned.serverNames, ...next.serverNames])],
  };
}

export class McpRuntime {
  private readonly manager: McpManager;
  private readonly listeners = new Set<() => void>();
  private refreshPromise: Promise<McpRuntimeState> | undefined;
  private started = false;
  private closed = false;
  private state: McpRuntimeState;
  private base: McpBaseSelection = { mode: "off" };
  private readonly leases: McpLeaseView[] = [];
  private readonly failureHints = new Map<string, McpFailureHint>();
  private readonly unregisterDispatcher: () => void;
  private readonly unsubscribeManager: () => void;

  constructor(options: McpRuntimeOptions = {}) {
    this.manager = options.manager ?? new McpManager(resolveManagerOptions(options));
    const snapshot = emptySnapshot();
    const selection = { mode: "off" } as const;
    this.state = Object.freeze({
      snapshot,
      selection,
      refreshing: false,
      activeToolCount: 0,
      catalogSignature: catalogSignature([], JSON.stringify(selection)),
    });
    this.unsubscribeManager = this.manager.subscribe((snapshot) => {
      if (this.closed) return;
      const collision = this.registerSnapshotTools(snapshot);
      this.publish({ snapshot, ...(collision ? { error: collision } : {}) });
    });
    this.unregisterDispatcher = registerExternalToolDispatcher({
      toolNames: () => this.toolNames(),
      hasTool: (name) => this.getTool(name) !== undefined,
      callTool: (name, args, callOptions) => this.callTool(name, args, callOptions ?? {}),
      canonicalizeToolName: (name) => this.canonicalizeToolName(name),
      classify: (name) => this.classify(name),
      isParallelSafe: (name) => this.isParallelSafe(name),
      unavailableToolMessage: (name) => this.unavailableToolMessage(name),
    });
  }

  setFailureHint(serverName: string, hint: McpFailureHint | undefined): void {
    if (hint) this.failureHints.set(serverName, hint);
    else this.failureHints.delete(serverName);
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getState = (): McpRuntimeState => this.state;

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  private reconcileSelection(snapshot: McpSnapshot, selection: McpRuntimeSelection): McpRuntimeSelection {
    if (snapshot === this.state.snapshot) return selection;
    const live = new Map(snapshot.statuses.map(({ name, source }) => [name, source.kind]));
    const off = { mode: "off" } as const;
    for (const { name, source } of this.state.snapshot.statuses) {
      const nowBuiltin = live.get(name) === "clai-builtin";
      const replaced = nowBuiltin !== (source.kind === "clai-builtin");
      if (!replaced && live.has(name)) continue;
      this.base = this.selectionWithout(name, this.base, off);
      selection = this.selectionWithout(name, selection);
      if (!replaced && !snapshot.available?.some((server) => server.name === name)) continue;
      for (const lease of this.leases) lease.selection = this.selectionWithout(name, lease.selection, off);
    }
    return selection;
  }

  private publish(input: {
    snapshot?: McpSnapshot | undefined;
    selection?: McpRuntimeSelection | undefined;
    refreshing?: boolean | undefined;
    error?: string | undefined;
  }): McpRuntimeState {
    const snapshot = input.snapshot ?? this.state.snapshot;
    const selection = this.reconcileSelection(snapshot, input.selection ?? this.state.selection);
    const tools = activeTools(snapshot, selection);
    const next: McpRuntimeState = Object.freeze({
      snapshot,
      selection,
      refreshing: input.refreshing ?? this.state.refreshing,
      activeToolCount: tools.length,
      catalogSignature: catalogSignature(tools, JSON.stringify(selection)),
      ...(input.error ? { error: input.error } : {}),
    });
    this.state = next;
    this.emit();
    return next;
  }

  private registerSnapshotTools(snapshot: McpSnapshot): string | undefined {
    const collisions: string[] = [];
    for (const tool of snapshot.tools) {
      const existing = registeredCanonicalForWire(tool.wireName);
      if (existing !== undefined && existing !== tool.canonicalName) {
        collisions.push(`${tool.wireName}: ${existing} / ${tool.canonicalName}`);
        continue;
      }
      registerWireName(tool.canonicalName, tool.wireName);
    }
    return collisions.length > 0
      ? `MCP tool wire-name collision(s): ${collisions.join(", ")}`
      : undefined;
  }

  get inputs(): McpManager["inputs"] {
    return this.manager.inputs;
  }

  start(): Promise<McpRuntimeState> {
    return this.refresh();
  }

  async ensureReady(): Promise<McpRuntimeState> {
    if (!this.started) return await this.refresh();
    if (this.refreshPromise) return await this.refreshPromise;
    return this.state;
  }

  async refresh(options: { force?: boolean } = {}): Promise<McpRuntimeState> {
    if (this.closed) return this.state;
    if (this.refreshPromise) {
      const current = await this.refreshPromise;
      if (!options.force) return current;
      if (this.closed) return this.state;
    }
    this.started = true;
    let operation: Promise<McpSnapshot>;
    try {
      operation = options.force ? this.manager.forceRefresh() : this.manager.refresh();
    } catch (error) {
      return this.publish({ refreshing: false, error: errorText(error) });
    }
    this.publish({ snapshot: this.manager.snapshot(), refreshing: true });
    const promise = operation
      .then((snapshot) => {
        const collision = this.registerSnapshotTools(snapshot);
        return this.publish({
          snapshot,
          refreshing: false,
          ...(collision ? { error: collision } : {}),
        });
      })
      .catch((error) => this.publish({ refreshing: false, error: errorText(error) }));
    this.refreshPromise = promise;
    try {
      return await promise;
    } finally {
      if (this.refreshPromise === promise) this.refreshPromise = undefined;
    }
  }

  async registerSessionServer(definition: McpServerDefinition): Promise<McpRuntimeState> {
    if (this.closed) throw new Error("MCP runtime is closed.");
    if (this.refreshPromise) await this.refreshPromise;
    const snapshot = await this.manager.registerSessionServer(definition);
    this.started = true;
    const collision = this.registerSnapshotTools(snapshot);
    return this.publish({ snapshot, refreshing: false, ...(collision ? { error: collision } : {}) });
  }

  async reconnect(serverName: string, signal?: AbortSignal): Promise<McpRuntimeState> {
    await this.ensureReady();
    return this.connectServers(() => this.manager.reconnect(serverName, signal));
  }

  async startAvailable(names: readonly string[], signal?: AbortSignal): Promise<McpRuntimeState> {
    const state = await this.ensureReady();
    if (!state.snapshot.available?.some((entry) => names.includes(entry.name))) return state;
    return this.connectServers(() => this.manager.startAvailable(names, signal));
  }

  private async connectServers(connect: () => Promise<McpSnapshot>): Promise<McpRuntimeState> {
    if (this.closed) return this.state;
    this.publish({ refreshing: true });
    try {
      const snapshot = await connect();
      if (this.closed) return this.state;
      const collision = this.registerSnapshotTools(snapshot);
      return this.publish({
        snapshot,
        refreshing: false,
        ...(collision ? { error: collision } : {}),
      });
    } catch (error) {
      return this.publish({ refreshing: false, error: errorText(error) });
    }
  }

  private selectionWithout(
    serverName: string,
    selection = this.state.selection,
    fallback: McpRuntimeSelection = this.base,
  ): McpRuntimeSelection {
    if (selection.mode !== "servers") return selection;
    const kept = selection.serverNames.filter((name) => name !== serverName);
    if (kept.length === selection.serverNames.length) return selection;
    return kept.length > 0 ? { mode: "servers", serverNames: kept } : fallback;
  }

  isStopped(serverName: string): boolean {
    return this.manager.isStopped(serverName);
  }

  async stopServer(serverName: string): Promise<McpRuntimeState> {
    if (this.closed) return this.state;
    if (this.refreshPromise) await this.refreshPromise.catch(() => undefined);
    const resolved = this.manager.resolveServerName(serverName) ?? serverName;
    try {
      const snapshot = await this.manager.stop(resolved);
      this.base = this.selectionWithout(resolved, this.base, { mode: "off" });
      return this.publish({
        snapshot,
        refreshing: false,
        selection: this.selectionWithout(resolved),
      });
    } catch (error) {
      return this.publish({ refreshing: false, error: errorText(error) });
    }
  }

  private adoptSelectionInLeases(selection: McpRuntimeSelection): void {
    for (const lease of this.leases) {
      const additions = activeTools(this.state.snapshot, selection).filter(
        (tool) => !lease.snapshot.toolsByCanonicalName.has(tool.canonicalName),
      );
      if (additions.length > 0) {
        const tools = Object.freeze([...lease.snapshot.tools, ...additions]);
        lease.snapshot = Object.freeze({
          ...this.state.snapshot,
          tools,
          toolsByCanonicalName: new Map(tools.map((tool) => [tool.canonicalName, tool])),
          toolsByWireName: new Map(tools.map((tool) => [tool.wireName, tool])),
        });
      }
      lease.selection = widenSelection(lease.selection, selection);
      lease.explicitSelection = true;
    }
  }

  selectAll(): McpRuntimeState {
    this.base = { mode: "all" };
    this.adoptSelectionInLeases(this.base);
    const state = this.publish({ selection: this.base });
    return state;
  }

  selectOff(): McpRuntimeState {
    this.base = { mode: "off" };
    this.adoptSelectionInLeases(this.base);
    const state = this.publish({ selection: this.base });
    return state;
  }

  serverNames(includeAvailable = false): ReadonlySet<string> {
    const { snapshot } = this.state;
    const choices = includeAvailable ? serverChoices(snapshot) : snapshot.statuses;
    return new Set(choices
      .filter(({ status }) => status === "ready" || status === "available")
      .map(({ name }) => name));
  }

  private assertKnownServers(serverNames: readonly string[]): void {
    for (const name of serverNames) {
      if (!this.state.snapshot.statuses.some((status) => status.name === name)) {
        throw new Error(`Unknown MCP server "${name}".`);
      }
    }
  }

  selectServers(serverNames: readonly string[]): McpRuntimeState {
    const unique = [...new Set(serverNames)];
    this.assertKnownServers(unique);
    const selection: McpRuntimeSelection =
      unique.length === 0 ? this.base : { mode: "servers", serverNames: unique };
    this.base = selection;
    this.adoptSelectionInLeases(selection);
    const state = this.publish({ selection });
    return state;
  }

  selectServer(serverName: string): McpRuntimeState {
    return this.selectServers([serverName]);
  }

  applyMentionSelection(text: string): McpRuntimeState {
    const names = mcpMentionNames(text, this.serverNames());
    const selection: McpRuntimeSelection =
      names.length > 0 ? { mode: "servers", serverNames: names } : this.base;
    if (sameSelection(this.state.selection, selection)) return this.state;
    return this.publish({ selection });
  }

  async prepareMentions(text: string, mode: Mode = "agent", signal?: AbortSignal): Promise<void> {
    if (mode !== "agent" || !hasMcpMentionSyntax(text)) return;
    signal?.throwIfAborted();
    const { snapshot } = await this.ensureReady();
    const available = new Set(snapshot.available?.map(({ name }) => name));
    const names = mcpMentionNames(text, available);
    if (!names.length) return;
    await this.startAvailable(names, signal);
    signal?.throwIfAborted();
  }

  commitMentionSelection(text: string): McpRuntimeState {
    const selectable = this.state.snapshot.statuses.filter((entry) => entry.status === "ready" ||
      (entry.source.kind === "clai-builtin" && (entry.status === "error" || entry.status === "degraded")));
    const names = mcpMentionNames(text, new Set(selectable.map(({ name }) => name)));
    return names.length > 0 ? this.selectServers(names) : this.state;
  }

  beginTurn(): McpTurnLease {
    const lease: McpLeaseView = {
      snapshot: this.state.snapshot,
      selection: this.state.selection,
    };
    this.leases.push(lease);
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        const index = this.leases.indexOf(lease);
        if (index >= 0) this.leases.splice(index, 1);
      },
    };
  }

  private liveView(): McpView {
    return { snapshot: this.state.snapshot, selection: this.state.selection };
  }

  private view(): McpView {
    return this.leases.at(-1) ?? this.liveView();
  }

  private promptView(): McpView {
    const lease = this.leases.at(-1);
    if (!lease) return this.liveView();
    const selection = lease.explicitSelection ? this.base : lease.selection;
    return { snapshot: lease.snapshot, selection };
  }

  private views(): McpView[] {
    return [this.view(), ...this.leases, this.liveView()];
  }

  private reaSelectionHint(view: McpView, readOnly?: boolean, readOnlyTargets = false): string | undefined {
    if (!canManageRea(view.snapshot)) return undefined;
    if (serverSelected(view.selection, REA_SERVER) && view.snapshot.statuses.some(
      (status) => status.name === REA_SERVER && status.status === "ready",
    )) return undefined;
    if (readOnlyTargets) return `${REA_SERVER} starts on demand. Enable it for this worker with mcp.enable ${JSON.stringify({ server: REA_SERVER })}.`;
    return `${REA_SERVER} starts on demand. ${reaActivationHint(readOnly)}`;
  }

  currentTool(name: string): McpToolMetadata | undefined {
    return this.currentToolInView(this.promptView(), name);
  }

  currentToolInView(view: McpView, name: string): McpToolMetadata | undefined {
    const tool = view.snapshot.toolsByCanonicalName.get(name);
    if (!tool || !serverSelected(view.selection, tool.serverName)) return undefined;
    const live = this.state.snapshot.toolsByCanonicalName.get(name);
    if (!live || !sameToolContract(live, tool) || this.getToolInView(view, name) !== tool) return undefined;
    return tool;
  }

  toolDefinitions(options: { askMode?: boolean } = {}): ToolDefinition[] {
    const view = this.view();
    return activeTools(view.snapshot, view.selection)
      .filter((tool) => !options.askMode || tool.readOnly)
      .map(definitionFor);
  }

  toolNames(options: { askMode?: boolean } = {}): string[] {
    const { snapshot, selection } = this.view();
    return activeTools(snapshot, selection).filter(tool => !options.askMode || tool.readOnly).map(tool => tool.canonicalName);
  }

  getToolInView(
    view: McpView,
    name: string,
    options: { includeUnselected?: boolean } = {},
  ): McpToolMetadata | undefined {
    const mapped = fromWireName(name) ?? name;
    const tool = resolveToolMetadata(view, name, mapped);
    if (!tool) return undefined;
    if (registeredCanonicalForWire(tool.wireName) !== tool.canonicalName) return undefined;
    if (!options.includeUnselected && !serverSelected(view.selection, tool.serverName)) return undefined;
    return tool;
  }

  getTool(
    name: string,
    options: { includeUnselected?: boolean } = {},
  ): McpToolMetadata | undefined {
    for (const view of this.views()) {
      const tool = this.getToolInView(view, name, options);
      if (tool) return tool;
    }
    return undefined;
  }

  unavailableToolMessage(name: string, readOnly = false): string {
    return this.unavailableToolMessageFor(this.promptView(), name, readOnly);
  }

  unavailableToolMessageFor(view: McpView, name: string, readOnly = false, readOnlyTargets = false): string {
    const known = this.getToolInView(view, name, { includeUnselected: true });
    const canonical = known?.canonicalName ?? fromWireName(name) ?? name;
    if (canonical.startsWith(`mcp.${REA_SERVER}.`)) {
      const rea = this.reaSelectionHint(view, readOnly, readOnlyTargets);
      if (rea) return `MCP tool ${JSON.stringify(canonical)} is unavailable. ${rea}`;
    }
    if (known) return this.inactiveToolMessage(known, readOnly);
    const { snapshot, selection } = view;
    const active = activeTools(snapshot, selection).filter(tool => !readOnly || tool.readOnly);
    const label = JSON.stringify(compactDescription(name, 150));
    if (!active.length) return `MCP tool ${label} is unavailable: no MCP tools are active for this turn. ${inactiveGuidance({ askMode: readOnly })}`;
    const query = canonical.replace(/^mcp\.[^.]+\./, "").slice(0, 160);
    const matches = searchTools(active, query).matches.slice(0, 3).map(tool => tool.canonicalName);
    const hint = matches.length ? ` Possible matches: ${compactDescription(matches.join(", "), 400)}.` : "";
    return `MCP tool ${label} does not exist.${hint} Search with mcp.tools using capability keywords or an optional server; use the exact returned dotted name (${active.length} total).`;
  }

  private inactiveToolMessage(tool: McpToolMetadata, readOnly: boolean): string {
    const { canonicalName, serverName } = tool;
    const status = this.state.snapshot.statuses.find(candidate => candidate.name === serverName);
    if (status?.status === "stopped") {
      return `MCP tool ${canonicalName} is unavailable: server ${serverName} was stopped for this session. Ask the user to run /mcp start ${serverName} to bring it back.`;
    }
    if (status?.status === "ready") {
      const action = readOnly ? `Ask the user to select /mcp ${serverName}` : `Use mcp.enable ${JSON.stringify({ server: serverName })}`;
      return `MCP tool ${canonicalName} is not active. ${action}, or mention @mcp:${serverName} in the prompt. Use mcp.tools only for missing details.`;
    }
    return `MCP tool ${canonicalName} is not active: server ${serverName} is ${status?.status ?? "unavailable"}${status?.detail ? ` (${status.detail})` : ""}. Mention @mcp:${serverName} in the prompt, or run /mcp status.`;
  }

  canonicalizeToolName(name: string): string {
    return this.getTool(name)?.canonicalName ?? fromWireName(name) ?? name;
  }

  classify(name: string): RiskDecision | undefined {
    const tool = this.getTool(name);
    if (!tool) return undefined;
    if (tool.readOnly) {
      return {
        level: "safe",
        reason: `MCP server ${tool.serverName} marks ${tool.toolName} read-only`,
      };
    }
    return {
      level: "confirm",
      reason: tool.destructive
        ? `MCP server ${tool.serverName} marks ${tool.toolName} as potentially destructive`
        : `MCP tool ${tool.canonicalName} is not marked read-only`,
    };
  }

  isParallelSafe(name: string): boolean {
    const tool = this.getTool(name);
    return tool?.readOnly === true && (tool.serverName !== REA_SERVER || !canManageRea(this.state.snapshot));
  }

  serverCwd(serverName: string): { readonly known: true; readonly cwd: string } | { readonly known: false } {
    const server = this.manager.getDiscovery().servers.find((entry) => entry.name === serverName);
    if (!server || server.config.transport !== "stdio") return { known: false };
    const configured = server.config.cwd;
    const base = this.manager.discoveryWorkspaceFolder ?? process.cwd();
    return { known: true, cwd: configured ? resolve(base, configured) : process.cwd() };
  }

  private secretsFor(serverName: string): readonly string[] {
    const configured =
      this.manager.getDiscovery().servers.find((server) => server.name === serverName)
        ?.secretValues ?? [];
    return [...configured, ...this.manager.liveSecrets(serverName)];
  }

  private normalizeResult(tool: McpToolMetadata, result: McpNormalizedResult): ToolResult {
    const secrets = this.secretsFor(tool.serverName);
    const text = redactSecrets(result.text.trim(), secrets);
    const outcome = result.ok ? "completed successfully" : "reported an error";
    let output = text || `MCP tool ${tool.canonicalName} ${outcome} without textual output.`;
    if (!result.ok && tool.serverName === "firefox" && /unexpectedly closed|profile folder/i.test(text)) {
      const builtin = this.manager.getDiscovery().servers.some((server) =>
        server.name === tool.serverName && server.source.kind === "clai-builtin");
      if (builtin) output += "\nCheck that Firefox can start with a new temporary profile. Update Firefox or set CLAI_FIREFOX_PATH to a current executable and restart clai.";
    }
    return {
      ok: result.ok,
      output,
      exitCode: result.ok ? 0 : 1,
      ...(result.chatImages.length > 0 ? { images: [...result.chatImages] } : {}),
    };
  }

  private progressOptions(tool: McpToolMetadata, options: McpRequestOptions): McpRequestOptions {
    const { onProgress } = options;
    if (!onProgress) return options;
    const initial = this.secretsFor(tool.serverName);
    return {
      ...options,
      onProgress: message => {
        const secrets = [...new Set([...initial, ...this.secretsFor(tool.serverName)])]
          .sort((left, right) => right.length - left.length);
        const text = sanitizeDisplayText(redactSecrets(message, secrets)).replace(/\s+/g, " ").trim().slice(0, 400);
        if (text) onProgress(text);
      },
    };
  }

  private failureOutput(tool: McpToolMetadata, args: Record<string, unknown>, output: string, coerced: readonly string[]): string {
    const custom = this.failureHints.get(tool.serverName)?.({ tool, args, output });
    const advice = isArgumentRejection(output) ? `\n${argumentHint(tool)}` : "";
    const note = coerced.length ? `\n(note: clai coerced string argument(s) ${coerced.join(", ")} to the declared type; check the tool schema.)` : "";
    return redactSecrets((custom ?? output + advice) + note, this.secretsFor(tool.serverName));
  }

  private callError(tool: McpToolMetadata, error: unknown): ToolResult {
    const kind = error instanceof McpTransportError ? error.kind : undefined;
    const redacted = redactSecrets(errorText(error), this.secretsFor(tool.serverName));
    const advice = isArgumentRejection(redacted) ? `\n${argumentHint(tool)}` : "";
    const output = `MCP tool ${tool.canonicalName} failed: ${redacted}${advice}`;
    return { ok: false, output: redactSecrets(output, this.secretsFor(tool.serverName)), exitCode: kind === "cancelled" ? 130 : kind === "timeout" ? 124 : 1 };
  }

  private needsOpenTarget(tool: McpToolMetadata): boolean {
    return tool.serverName === REA_SERVER && canManageRea(this.state.snapshot) && reaAvailability(this)?.open.has(tool.toolName) === true;
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    options: McpRequestOptions = {},
  ): Promise<ToolResult> {
    const tool = this.getTool(name);
    if (!tool) return { ok: false, exitCode: 1, output: this.unavailableToolMessage(name) };
    return this.callResolvedTool(tool, args, options);
  }

  async callResolvedTool(
    tool: McpToolMetadata,
    args: Record<string, unknown>,
    options: McpRequestOptions = {},
  ): Promise<ToolResult> {
    const live = this.state.snapshot.toolsByCanonicalName.get(tool.canonicalName);
    if (live && !sameToolContract(live, tool)) {
      return {
        ok: false,
        exitCode: 1,
        output: `MCP tool ${tool.canonicalName} changed during this turn. Inspect its current schema with mcp.tools and call it again in a new turn.`,
      };
    }
    try {
      const { args: coercedArgs, coerced } = coerceArgumentsForSchema(args, tool.inputSchema);
      const issue = options.signal?.aborted ? undefined : inputIssue(tool, coercedArgs, this.needsOpenTarget(tool));
      if (issue) return { ok: false, exitCode: 1, output: redactSecrets(issue, this.secretsFor(tool.serverName)) };
      const result = await this.manager.callTool(tool.canonicalName, coercedArgs, this.progressOptions(tool, options));
      const normalized = this.normalizeResult(tool, result);
      if (!normalized.ok) normalized.output = this.failureOutput(tool, coercedArgs, normalized.output, coerced);
      return normalized;
    } catch (error) {
      return this.callError(tool, error);
    }
  }

  async agentList(options: McpAgentMode = {}): Promise<ToolResult> {
    await this.ensureReady();
    return this.listServersFor(this.liveView(), options);
  }

  listServersFor(view: McpView, options: McpAgentMode = {}): ToolResult {
    const state = { snapshot: view.snapshot, selection: view.selection };
    const statuses = serverChoices(state.snapshot);
    const lines = [`MCP selection: ${mcpSelectionLabel(state.selection)}.`];
    if (statuses.length === 0) lines.push("No MCP servers are configured.");
    for (const status of statuses) {
      if (status.status === "available") {
        lines.push(`- ${status.name}: available; ${status.source.path}; ${status.detail}`);
        continue;
      }
      lines.push(
        `- ${status.name}: ${status.status}; transport=${status.transport}; source=${status.source.kind}; tools=${status.toolCount}${status.detail ? `; ${status.detail}` : ""}`,
      );
    }
    if (state.snapshot.invalid.length > 0) {
      lines.push(
        `Invalid servers: ${state.snapshot.invalid
          .map((entry) => `${entry.name} (${entry.errors.join("; ")})`)
          .join(", ")}`,
      );
    }
    const readOnly = options.askMode || options.planMode;
    if (state.selection.mode === "off") {
      lines.push(readOnly
        ? "Ask the user to select a server with /mcp <server>."
        : "Use mcp.enable with a specific server to start a built-in or select a connected server, then use mcp.call.");
    }
    const rea = this.reaSelectionHint(view, readOnly, options.readOnlyTargets);
    if (rea) lines.push(rea);
    return { ok: true, output: lines.join("\n"), exitCode: 0 };
  }

  private emptyCatalog(view: McpView, server?: string, readOnly?: boolean, readOnlyTargets = false): ToolResult {
    if (!server) {
      return { ok: true, output: "No live MCP tools are available. Use mcp.list to inspect servers and their connection status.", exitCode: 0 };
    }
    const status = serverChoices(view.snapshot).find((entry) => entry.name === server);
    if (status?.status === "available") {
      const action = readOnly ? `ask the user to run /mcp ${server}` : `use mcp.enable for ${server}`;
      return { ok: true, output: `${status.source.path} is available on demand; ${action} to load its tools.`, exitCode: 0 };
    }
    const rea = server === REA_SERVER ? this.reaSelectionHint(view, readOnly, readOnlyTargets) : undefined;
    const detail = status ? ` Status: ${status.status}${status.detail ? ` (${status.detail})` : ""}.` : "";
    const next = rea ?? "Use mcp.list to inspect servers; mcp.connect reconnects a configured server and mcp.login starts required OAuth sign-in.";
    return { ok: true, output: `No live MCP tools for server "${server}".${detail} ${next}`, exitCode: 0 };
  }

  private toolAvailability(tool: McpToolMetadata, view: McpView, options: McpAgentMode): string {
    if (options.askMode && !tool.readOnly) return "unavailable in ask mode";
    if (options.readOnlyTargets && !tool.readOnly) return "unavailable to read-only workers";
    if (registeredCanonicalForWire(tool.wireName) !== tool.canonicalName) return "unavailable; name collision";
    if (serverSelected(view.selection, tool.serverName)) {
      const pinned = view.snapshot.toolsByCanonicalName.get(tool.canonicalName);
      return pinned && !sameToolContract(pinned, tool) ? "changed during this turn; use this schema in a new turn" : "active";
    }
    return this.activationHint(tool.serverName, options);
  }

  private activationHint(server: string, options: McpAgentMode): string {
    if (server === REA_SERVER && canManageRea(this.state.snapshot)) {
      if (options.askMode || options.planMode) return "inactive; enable with /rea use (user)";
      if (options.readOnlyTargets) return `inactive; enable with mcp.enable ${JSON.stringify({ server })}`;
      return `inactive; enable with ${REA_ENABLE_CALL}`;
    }
    if (options.askMode) return `inactive; the user can select it with /mcp ${server} or @mcp:${server}`;
    return `inactive; enable with mcp.enable ${JSON.stringify({ server })}`;
  }

  agentSearch(query: unknown, mode: McpAgentMode): ToolResult {
    return this.searchFor(query, mode, this.promptView());
  }

  searchFor(query: unknown, mode: McpAgentMode, view: McpView): ToolResult {
    if (typeof query !== "string" || !query.trim() || query.length > 500) {
      return { ok: false, exitCode: 1, output: "Expected a search query of 1–500 characters." };
    }
    const { snapshot, selection } = view;
    const available = activeTools(snapshot, selection).filter(tool => !(mode.askMode || mode.readOnlyTargets) || tool.readOnly);
    const { matches } = searchTools(available, query.trim());
    const loaded: ToolDefinition[] = [];
    let remaining = 12_000;
    for (const tool of withPrerequisites(matches.slice(0, 3), available, 6)) {
      if (!this.currentToolInView(view, tool.canonicalName)) continue;
      const definition = definitionFor(tool);
      const size = JSON.stringify(definition).length + 1;
      if (size > remaining) continue;
      remaining -= size;
      loaded.push(definition);
    }
    return { ok: true, exitCode: 0, output: JSON.stringify(loaded), mcpTools: loaded.map(tool => tool.name) };
  }

  async agentTools(
    server?: string,
    options: McpToolQuery & McpAgentMode = {},
  ): Promise<ToolResult> {
    await this.ensureReady();
    return this.catalogFor(server, options, this.liveView(), this.promptView());
  }

  catalogFor(
    server: string | undefined,
    options: McpToolQuery & McpAgentMode,
    view: McpView,
    advertised: McpView,
  ): ToolResult {
    const resolved = server ? this.manager.resolveServerName(server) ?? server : undefined;
    const tools = view.snapshot.tools.filter(tool => !resolved || tool.serverName === resolved);
    if (!tools.length) return this.emptyCatalog(view, resolved, options.askMode || options.planMode, options.readOnlyTargets);
    return toolCatalogPage(tools, { ...options, server: resolved }, tool => {
      const availability = this.toolAvailability(tool, advertised, options);
      const label = `- ${tool.canonicalName} [${safetyTag(tool)}; ${availability}]`;
      if (options.namesOnly) return label;
      const description = tool.description.trim() || tool.title?.trim() || `MCP tool ${tool.toolName}`;
      const requires = tool.prerequisites?.length ? `Requires: ${tool.prerequisites.join(", ")}. ` : "";
      return `${label} args=${JSON.stringify(tool.inputSchema)}: ${requires}${description}`;
    }, JSON.stringify([advertised.selection, options.planMode]));
  }

  enabledSummary(prefix: string, state: McpRuntimeState, readOnlyTargets = false): string {
    const names = activeTools(state.snapshot, state.selection).filter(tool => !readOnlyTargets || tool.readOnly).map(tool => tool.canonicalName);
    if (!names.length && readOnlyTargets) return `${prefix} No callable read-only tools. Check mcp.tools or ask the parent for help.`;
    if (!names.length) return `${prefix} No callable tools. Check connection status with mcp.list.`;
    const preview = names.length <= ENABLED_TOOL_PREVIEW ? names.join(", ") : "see the current MCP catalog";
    return `${prefix} Active tools: ${names.length}. Callable now: ${preview}. Use mcp.call this turn; call one instead of enabling again. Use mcp.tools only for missing schemas or details.`;
  }

  async agentEnable(target?: string | readonly string[], signal?: AbortSignal): Promise<ToolResult> {
    await this.ensureReady();
    try {
      signal?.throwIfAborted();
      if (selectsAllMcpServers(target)) {
        const state = this.selectAll();
        return {
          ok: true,
          output: this.enabledSummary("Enabled all live MCP servers.", state),
          exitCode: 0,
        };
      }
      if (target === "off") {
        this.selectOff();
        return {
          ok: true,
          output: "MCP tools disabled for this session.",
          exitCode: 0,
        };
      }
      const names = typeof target === "string" ? [target] : [...new Set(target)];
      return await this.enableNamedServers(names, signal);
    } catch (error) {
      return { ok: false, output: errorText(error), exitCode: 1 };
    }
  }

  private async enableNamedServers(names: string[], signal?: AbortSignal): Promise<ToolResult> {
    const useRea = names.includes(REA_SERVER) && canManageRea(this.state.snapshot);
    await this.prepareSelection(useRea ? names.filter((name) => name !== REA_SERVER) : names, signal);
    const options = signal ? { signal } : {};
    const connected = useRea ? await manageRea(this, "enable", options) : undefined;
    if (connected && !connected.ok) return connected;
    signal?.throwIfAborted();
    const state = this.selectServers(names);
    const summary = `Enabled MCP servers: ${names.join(", ")}.`;
    if (!connected) return { ok: true, output: this.enabledSummary(summary, state), exitCode: 0 };
    return names.length === 1 ? connected : { ...connected, output: `${summary}\n${connected.output}` };
  }

  async prepareSelection(names: readonly string[], signal?: AbortSignal): Promise<void> {
    const choices = serverChoices(this.state.snapshot);
    for (const name of names) {
      if (!choices.some((status) => status.name === name)) throw new Error(`Unknown MCP server "${name}".`);
    }
    const state = await this.startAvailable(names, signal);
    signal?.throwIfAborted();
    const failed = state.snapshot.statuses.filter((entry) =>
      entry.source.kind === "clai-builtin" && names.includes(entry.name) && entry.status !== "ready");
    if (failed.length) {
      throw new Error(failed.map(({ name, status, detail }) => `${name} is ${status}: ${detail}. Use /mcp start ${name} to retry.`).join("\n"));
    }
  }

  async agentConnect(serverName: string, signal?: AbortSignal): Promise<ToolResult> {
    if (!serverName || serverName.trim().length === 0) {
      return {
        ok: false,
        output: "mcp.connect requires a server name.",
        exitCode: 1,
      };
    }
    const state = await this.reconnect(serverName, signal);
    if (signal?.aborted) return { ok: false, output: "MCP connection cancelled.", exitCode: 1 };
    const resolved = this.manager.resolveServerName(serverName) ?? serverName;
    const status = state.snapshot.statuses.find((entry) => entry.name === resolved);
    if (!status) {
      return {
        ok: false,
        output: `Unknown MCP server "${serverName}".`,
        exitCode: 1,
      };
    }
    const ok = status.status === "ready";
    if (ok && serverSelected(this.base, resolved)) this.adoptSelectionInLeases(this.base);
    return {
      ok,
      output: `MCP server ${resolved} is ${status.status}${status.detail ? ` (${status.detail})` : ""}.`,
      exitCode: ok ? 0 : 1,
    };
  }

  async agentAdd(options: { name?: string; json?: string }): Promise<ToolResult> {
    const json = options.json?.trim();
    if (json) return this.saveServer(json, false);
    const name = options.name?.trim();
    const catalog = KNOWN_MCP_SERVERS.map((server) => server.id).join(", ");
    if (!name) {
      return { ok: false, output: `mcp.add requires a catalog name or a JSON server definition. Catalog: ${catalog}.`, exitCode: 1 };
    }
    const known = knownMcpServer(name);
    if (!known) {
      const choices = serverChoices((await this.ensureReady()).snapshot);
      const builtin = choices.find((entry) => entry.name === name.toLowerCase() && entry.source.kind === "clai-builtin");
      if (builtin) return { ok: true, output: `${builtin.name} is built in. Use mcp.enable to select it. No config written.`, exitCode: 0 };
      return { ok: false, output: `Unknown catalog server "${name}". Available: ${catalog}. Or pass json with a full server definition.`, exitCode: 1 };
    }
    const existing = this.state.snapshot.statuses.find((status) => status.name === known.id);
    if (existing) {
      return {
        ok: true,
        output: `MCP server ${known.id} is already configured (${existing.status}${existing.detail ? ` · ${existing.detail}` : ""}). Use mcp.connect to reconnect or mcp.enable to activate it.`,
        exitCode: 0,
      };
    }
    const plan = planKnownMcpInstall(known);
    if (plan.missingSecrets.length > 0) {
      const needs = plan.missingSecrets
        .map((secret) => `${secret.env}${secret.hint ? ` (get it: ${secret.hint})` : ""}`)
        .join(", ");
      return {
        ok: false,
        output: `MCP server ${known.id} needs ${needs}. Export the environment variable(s), or ask the user to run /mcp add ${known.id} which prompts for them securely.`,
        exitCode: 1,
      };
    }
    return this.saveServer(JSON.stringify({ [known.id]: plan.entry }), known.oauth === true);
  }

  private async saveServer(snippet: string, oauth: boolean): Promise<ToolResult> {
    const workspaceFolder = this.manager.discoveryWorkspaceFolder;
    const written = await writeProjectMcpServer(snippet, {
      ...(workspaceFolder ? { workspaceFolder } : {}),
    });
    if (!written.ok) {
      return {
        ok: false,
        output: `MCP config not changed · ${written.displayPath} · ${written.error}`,
        exitCode: 1,
      };
    }
    const state = await this.refresh();
    const status = state.snapshot.statuses.find(
      (candidate) => candidate.name === written.serverName,
    );
    const base = `${written.replaced ? "Updated" : "Added"} MCP server ${written.serverName} in ${written.displayPath}`;
    if (status?.status === "ready" && !this.manager.needsSignIn(written.serverName)) {
      return {
        ok: true,
        output: `${base} · live with ${status.toolCount} tools. Enable with mcp.enable ${written.serverName} to call them.`,
        exitCode: 0,
      };
    }
    if (oauth && this.manager.canLogin(written.serverName)) {
      return {
        ok: true,
        output: `${base} · sign-in required. Call mcp.login ${written.serverName} to authenticate, then mcp.enable ${written.serverName}.`,
        exitCode: 0,
      };
    }
    const detail = status ? [status.status, status.detail].filter(Boolean).join(" · ") : "not discovered";
    return { ok: false, output: `${base} · status: ${detail}.`, exitCode: 1 };
  }

  agentRea(action: string, signal?: AbortSignal): Promise<ToolResult> {
    return manageRea(this, action, signal ? { signal } : {});
  }

  async agentLogin(serverName: string): Promise<McpLoginResult> {
    if (!serverName || serverName.trim().length === 0) {
      return {
        ok: false,
        output: "mcp.login requires a server name.",
        exitCode: 1,
      };
    }
    const result = await this.manager.login(serverName);
    if (result.ok) {
      const connected = await this.agentConnect(serverName);
      if (!connected.ok) return connected;
    }
    return {
      ok: result.ok,
      output: result.detail,
      exitCode: result.ok ? 0 : 1,
      ...(result.need ? { signInNeed: result.need } : {}),
    };
  }

  canLogin(serverName: string): boolean {
    return this.manager.canLogin(serverName);
  }

  needsSignIn(serverName: string): boolean {
    return this.manager.needsSignIn(serverName);
  }

  signedIn(serverName: string): boolean {
    return this.manager.signedIn(serverName);
  }

  async signOut(serverName: string, options: { readonly reconnect: boolean } = { reconnect: true }): Promise<McpRuntimeState> {
    await this.manager.signOut(serverName);
    return options.reconnect ? this.reconnect(serverName) : this.state;
  }

  promptCatalog(options: McpPromptOptions): McpPromptCatalog {
    const view = this.promptView();
    const { snapshot, selection } = view;
    const notices: string[] = [];
    const rea = this.reaSelectionHint(view, options.askMode || options.planMode);
    if (rea) notices.push(rea);
    if (snapshot.invalid.length) {
      const invalid = snapshot.invalid.map(entry => `${entry.name} (${entry.errors.join("; ")})`);
      notices.push(compactDescription(`Invalid configured servers: ${invalid.join(", ")}`, 500));
    }
    if (this.state.error) notices.push(`Runtime warning: ${compactDescription(this.state.error, 500)}`);
    const tools = activeTools(snapshot, selection).filter(tool => !options.askMode || tool.readOnly);
    const signature = catalogSignature(tools, JSON.stringify(selection));
    return renderPromptCatalog(snapshot, tools, mcpSelectionLabel(selection), signature, options, notices);
  }

  promptContext(options: McpPromptOptions): string {
    return this.promptCatalog(options).context;
  }

  statusLabel(): string | undefined {
    const state = this.state;
    const configured = state.snapshot.statuses.length + state.snapshot.invalid.length;
    if (configured === 0) return state.refreshing ? "mcp connecting" : undefined;
    const ready = state.snapshot.statuses.filter((status) => status.status === "ready").length;
    if (state.selection.mode === "off") return `mcp off · ${ready}/${configured} live`;
    if (state.selection.mode === "servers") {
      return `mcp ${state.selection.serverNames.join(",")} · ${state.activeToolCount}t`;
    }
    return `mcp ${ready}/${configured} live · ${state.activeToolCount}t`;
  }

  async closeAll(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.leases.length = 0;
    this.unregisterDispatcher();
    this.unsubscribeManager();
    const closing = this.manager.closeAll();
    await Promise.all([closing, this.refreshPromise?.catch(() => undefined)]);
    const snapshot = emptySnapshot();
    this.publish({ snapshot, refreshing: false });
    this.listeners.clear();
  }
}
