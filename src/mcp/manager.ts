import { discoverMcpServers } from "./discovery.js";
import { McpServerInputs } from "./server-inputs.js";
import { SETUP_TIMEOUT } from "./builtins/cache.js";
import { builtinDefinitions, builtinLaunch, zapTransport } from "./builtins/servers.js";
import { zapConnectionIssue } from "./builtins/zap.js";
import { pathToFileURL } from "node:url";
import { safeCwd } from "../os/cwd.js";
import { McpClient, type McpClientOptions } from "./client.js";
import {
  burpDastBearerToken,
  burpDastConnectionIssue,
  isBurpDastReportingTool,
  isBurpDastServer,
} from "./burp-dast.js";
import { redactSecrets, redactToolDocumentation } from "./format.js";
import { toToolMetadata } from "./results.js";
import { applyDiscoveryPolicy } from "./discovery-policy.js";
import { allocateWireNames, canonicalToolName, toolIdentity } from "./names.js";
import {
  awaitMcpOperation,
  McpTransportError,
  withTimeout,
  type McpTransport,
} from "./transport.js";
import { StdioTransport } from "./transport-stdio.js";
import {
  LegacySseTransport,
  StreamableHttpTransport,
  type HttpTransportOptions,
} from "./transport-http.js";
import {
  createAuthProvider,
  type AuthProviderDeps,
  type OAuthConsentInfo,
} from "./auth/provider.js";
import type { McpAuthProvider } from "./auth/types.js";
import { McpSignInError, type McpSignInNeed } from "./auth/sign-in-error.js";
import type { McpElicitationResult, McpServerElicitationRequest } from "./elicitation.js";
import { MCP_STATELESS_PROTOCOL_VERSION } from "./types.js";
import type {
  McpDiscoveryOptions,
  McpDiscoveryResult,
  McpHttpConfig,
  McpInvalidServer,
  McpNormalizedResult,
  McpRequestOptions,
  McpServerDefinition,
  McpServerInfo,
  McpServerStatus,
  McpServerStatusKind,
  McpShadowedServer,
  McpSnapshot,
  McpToolMetadata,
  McpToolDescriptor,
} from "./types.js";

const DEFAULT_CONNECT_CONCURRENCY = 4;
const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 0;

const STOPPED_DETAIL = "stopped for this session; its tools are removed from model requests";

export interface McpLoginOutcome {
  readonly ok: boolean;
  readonly detail: string;
  readonly need?: McpSignInNeed | undefined;
}

export type McpTransportFactory = (definition: McpServerDefinition) => McpTransport;

export interface McpManagerOptions {
  readonly discovery?: McpDiscoveryOptions | undefined;
  readonly connectConcurrency?: number | undefined;
  readonly connectTimeoutMs?: number | undefined;
  readonly requestTimeoutMs?: number | undefined;
  readonly transportFactory?: McpTransportFactory | undefined;
  readonly clientOptions?: McpClientOptions | undefined;
  readonly openBrowser?: ((url: string) => Promise<void>) | undefined;
  readonly requestOAuthConsent?: ((info: OAuthConsentInfo) => Promise<boolean>) | undefined;
  readonly oauthInteractive?: boolean | undefined;
  readonly onDeviceAuthorization?: AuthProviderDeps["onDeviceAuthorization"];
  readonly onAuthorizationUrl?: AuthProviderDeps["onAuthorizationUrl"];
  readonly readCallbackUrl?: AuthProviderDeps["readCallbackUrl"];
  readonly requestElicitation?:
    | ((request: McpServerElicitationRequest) => Promise<McpElicitationResult>)
    | undefined;
  readonly authProviderFactory?:
    | ((definition: McpServerDefinition) => McpAuthProvider | undefined)
    | undefined;
}

interface ConnectionState {
  definition: McpServerDefinition;
  client: McpClient | undefined;
  status: McpServerStatusKind;
  tools: McpToolMetadata[];
  detail: string | undefined;
  authRequired?: boolean;
  serverInfo: McpServerInfo | undefined;
  instructions?: string | undefined;
  protocolVersion: string | undefined;
}

async function runBounded<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let index = 0;
  const size = Math.max(1, Math.min(limit, items.length));
  const runners = Array.from({ length: size }, async () => {
    while (index < items.length) {
      const current = items[index++]!;
      await worker(current);
    }
  });
  await Promise.all(runners);
}

export class McpManager {
  private readonly connections = new Map<string, ConnectionState>();
  private readonly sessionServers = new Map<string, McpServerDefinition>();
  private readonly authProviders = new Map<string, McpAuthProvider>();
  private readonly authSignatures = new Map<string, string>();
  private readonly stopped = new Set<string>();
  private readonly listeners = new Set<(snapshot: McpSnapshot) => void>();
  private readonly recoveries = new Map<string, Promise<McpSnapshot>>();
  private readonly catalogRefreshes = new Set<ConnectionState>();
  private readonly dirtyCatalogs = new Set<ConnectionState>();
  private operations = Promise.resolve();
  private readonly lifetime = new AbortController();
  private closed = false;
  private discovery: McpDiscoveryResult = {
    servers: [],
    shadowed: [],
    invalid: [],
    sources: [],
    warnings: [],
  };

  readonly inputs: McpServerInputs;

  constructor(private readonly options: McpManagerOptions = {}) {
    this.inputs = new McpServerInputs(options.discovery);
  }

  subscribe(listener: (snapshot: McpSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operations.then(operation);
    this.operations = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private get connectTimeoutMs(): number {
    return this.options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  }

  private get requestTimeoutMs(): number {
    return this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  private createTransport(definition: McpServerDefinition): McpTransport {
    const config = definition.config;
    if (config.transport === "stdio") {
      if (this.options.transportFactory) return this.options.transportFactory(definition);
      return new StdioTransport(config, {
        requestTimeoutMs: config.timeoutMs ?? this.requestTimeoutMs,
      });
    }
    const usesBearerHeader = isBurpDastServer(definition.name) && config.auth === undefined;
    const authConfig = usesBearerHeader ? { ...config, auth: { kind: "none" } as const } : config;
    const authProvider = this.buildAuthProvider(definition, authConfig);
    if (this.options.transportFactory) return this.options.transportFactory(definition);
    const httpOptions: HttpTransportOptions = {
      requestTimeoutMs: config.timeoutMs ?? this.requestTimeoutMs,
      ...(authProvider ? { authProvider } : {}),
    };
    if (config.transport === "sse") return new LegacySseTransport(config, httpOptions);
    return new StreamableHttpTransport(config, httpOptions);
  }

  private buildAuthProvider(
    definition: McpServerDefinition,
    config: McpHttpConfig,
  ): McpAuthProvider {
    const reusable = this.authProviders.get(definition.name);
    if (reusable && this.authSignatures.get(definition.name) === definition.signature) {
      return reusable;
    }
    if (this.options.authProviderFactory) {
      const custom = this.options.authProviderFactory(definition);
      if (custom) {
        this.rememberAuthProvider(definition, custom);
        return custom;
      }
    }
    const deps: AuthProviderDeps = {
      serverUrl: config.url,
      ...(this.options.openBrowser ? { openBrowser: this.options.openBrowser } : {}),
      ...(this.options.requestOAuthConsent
        ? { requestConsent: this.options.requestOAuthConsent }
        : {}),
      ...(this.options.oauthInteractive !== undefined
        ? { interactive: this.options.oauthInteractive }
        : {}),
      ...(this.options.onDeviceAuthorization
        ? { onDeviceAuthorization: this.options.onDeviceAuthorization }
        : {}),
      ...(this.options.onAuthorizationUrl
        ? { onAuthorizationUrl: this.options.onAuthorizationUrl }
        : {}),
      ...(this.options.readCallbackUrl ? { readCallbackUrl: this.options.readCallbackUrl } : {}),
    };
    const provider = createAuthProvider(config.auth ?? { kind: "oauth" }, deps);
    this.rememberAuthProvider(definition, provider);
    return provider;
  }

  private rememberAuthProvider(definition: McpServerDefinition, provider: McpAuthProvider): void {
    this.authProviders.set(definition.name, provider);
    this.authSignatures.set(definition.name, definition.signature);
  }

  canLogin(serverName: string): boolean {
    const definition = this.findDefinition(serverName);
    if (!definition || isBurpDastServer(definition.name) || definition.config.transport === "stdio") return false;
    const auth = definition.config.auth;
    return auth === undefined || auth.kind === "oauth";
  }

  needsSignIn(serverName: string): boolean {
    const definition = this.findDefinition(serverName);
    if (!definition || !this.canLogin(definition.name)) return false;
    if (this.connections.get(definition.name)?.authRequired) return true;
    const explicit = definition.config.transport !== "stdio" && definition.config.auth?.kind === "oauth";
    return explicit && (this.authProviders.get(definition.name)?.needsSignIn?.() ?? false);
  }

  signedIn(serverName: string): boolean {
    const name = this.resolveServerName(serverName);
    if (!name || !this.canLogin(name)) return false;
    return this.authProviders.get(name)?.needsSignIn?.() === false;
  }

  async signOut(serverName: string): Promise<void> {
    const name = this.resolveServerName(serverName);
    if (!name) return;
    const definition = this.findDefinition(name);
    const provider = this.authProviders.get(name) ?? (
      definition && this.canLogin(name) && definition.config.transport !== "stdio"
        ? this.buildAuthProvider(definition, definition.config)
        : undefined
    );
    await provider?.signOut?.();
  }

  resolveServerName(serverName: string): string | undefined {
    return this.findDefinition(serverName)?.name;
  }

  private findDefinition(serverName: string): McpServerDefinition | undefined {
    const direct =
      this.discovery.servers.find((server) => server.name === serverName) ??
      this.connections.get(serverName)?.definition;
    if (direct) return direct;
    const alias = this.discovery.shadowed.find(
      (entry) => entry.name === serverName && entry.shadowedByName !== serverName,
    );
    if (!alias) return undefined;
    return this.discovery.servers.find((server) => server.name === alias.shadowedByName);
  }

  liveSecrets(serverName: string): readonly string[] {
    const secrets = this.authProviders.get(serverName)?.liveSecrets() ?? [];
    if (!isBurpDastServer(serverName) || secrets.length > 0) return secrets;
    const config = this.connections.get(serverName)?.definition.config;
    const token = config?.transport === "http" ? burpDastBearerToken(config) : undefined;
    return token ? [token] : secrets;
  }

  private mergedSecrets(definition: McpServerDefinition): string[] {
    return [...definition.secretValues, ...this.liveSecrets(definition.name)];
  }

  getDiscovery(): McpDiscoveryResult {
    return this.discovery;
  }

  get discoveryWorkspaceFolder(): string | undefined {
    return this.options.discovery?.workspaceFolder;
  }

  async refresh(options: { force?: boolean } = {}): Promise<McpSnapshot> {
    return this.enqueue(() => this.refreshConnections(options));
  }

  registerSessionServer(definition: McpServerDefinition): Promise<McpSnapshot> {
    return this.enqueue(async () => {
      if (this.closed) throw new McpTransportError("closed", "MCP manager closed.");
      const configured = discoverMcpServers(this.options.discovery ?? {});
      if (configured.servers.some((server) => server.name === definition.name) ||
          configured.invalid.some((server) => server.name === definition.name)) {
        throw new Error(`MCP server name "${definition.name}" is already configured; rename it before using the managed integration.`);
      }
      this.sessionServers.set(definition.name, definition);
      this.stopped.delete(definition.name);
      return this.refreshConnections({});
    });
  }

  private discover(): McpDiscoveryResult {
    const discovered = discoverMcpServers(this.options.discovery, this.inputs);
    const claimed = new Set([...discovered.servers, ...discovered.invalid].map((server) => server.name));
    const sessions = [...this.sessionServers.values()].filter((server) => !claimed.has(server.name));
    const configured = { ...discovered, servers: [...discovered.servers, ...sessions] };
    const defaults = builtinDefinitions(configured, this.inputs.env, this.inputs.vault);
    return { ...configured, servers: [...configured.servers, ...defaults] };
  }

  private async refreshConnections(options: { force?: boolean }): Promise<McpSnapshot> {
    if (this.closed) return this.snapshot();
    await this.inputs.reload();
    this.discovery = this.discover();
    const next = new Map(this.discovery.servers.map((definition) => [definition.name, definition]));
    for (const [name, state] of this.connections) {
      const replacement = next.get(name);
      const wasBuiltin = state.definition.source.kind === "clai-builtin";
      if (replacement && wasBuiltin === (replacement.source.kind === "clai-builtin")) continue;
      await this.disposeConnection(state);
      this.connections.delete(name);
    }
    const toConnect: McpServerDefinition[] = [];
    for (const definition of this.discovery.servers) {
      if (await this.prepareConnection(definition, options.force === true)) toConnect.push(definition);
    }
    await runBounded(
      toConnect,
      this.options.connectConcurrency ?? DEFAULT_CONNECT_CONCURRENCY,
      (definition) => this.connect(definition),
    );
    return this.snapshot();
  }

  private async prepareConnection(definition: McpServerDefinition, force: boolean): Promise<boolean> {
    const existing = this.connections.get(definition.name);
    if (definition.disabled || this.stopped.has(definition.name)) {
      if (existing) await this.disposeConnection(existing);
      this.setIdleConnection(definition, definition.disabled ? "disabled" : "stopped");
      return false;
    }
    if (!existing && definition.source.kind === "clai-builtin") return false;
    if (existing && !await this.replaceConnection(existing, definition, force)) return false;
    this.setConnecting(definition);
    return true;
  }

  private async replaceConnection(state: ConnectionState, definition: McpServerDefinition, force: boolean): Promise<boolean> {
    const reusable = state.status === "ready" || definition.source.kind === "clai-builtin";
    if (reusable && !force && state.definition.signature === definition.signature) {
      state.definition = definition;
      return false;
    }
    await this.disposeConnection(state);
    return true;
  }

  private setConnecting(definition: McpServerDefinition): void {
    this.connections.set(definition.name, {
      definition, client: undefined, status: "connecting", tools: [],
      detail: undefined, serverInfo: undefined, protocolVersion: undefined,
    });
  }

  forceRefresh(): Promise<McpSnapshot> {
    return this.refresh({ force: true });
  }

  private setIdleConnection(
    definition: McpServerDefinition,
    status: Extract<McpServerStatusKind, "disabled" | "stopped">,
  ): void {
    this.connections.set(definition.name, {
      definition,
      client: undefined,
      status,
      tools: [],
      detail: status === "disabled" ? "disabled by configuration" : STOPPED_DETAIL,
      serverInfo: undefined,
      protocolVersion: undefined,
    });
  }

  isStopped(serverName: string): boolean {
    return this.stopped.has(this.resolveServerName(serverName) ?? serverName);
  }

  async stop(serverName: string): Promise<McpSnapshot> {
    return this.enqueue(() => this.stopConnection(serverName));
  }

  private async stopConnection(serverName: string): Promise<McpSnapshot> {
    const definition = this.findDefinition(serverName);
    if (!definition) return this.snapshot();
    const existing = this.connections.get(definition.name);
    if (existing) await this.disposeConnection(existing);
    this.stopped.add(definition.name);
    this.setIdleConnection(definition, "stopped");
    return this.snapshot();
  }

  async reconnect(name: string, signal?: AbortSignal): Promise<McpSnapshot> {
    return this.enqueue(() => this.reconnectConnection(name, signal));
  }

  async startAvailable(names: readonly string[], signal?: AbortSignal): Promise<McpSnapshot> {
    return this.enqueue(async () => {
      for (const name of names) {
        signal?.throwIfAborted();
        if (this.availableBuiltins().some((entry) => entry.name === name)) {
          await this.reconnectConnection(name, signal);
        }
      }
      return this.snapshot();
    });
  }

  private async reconnectConnection(name: string, signal?: AbortSignal): Promise<McpSnapshot> {
    signal?.throwIfAborted();
    if (this.closed) return this.snapshot();
    const definition = this.findDefinition(name);
    if (!definition) return this.snapshot();
    const resolved = definition.name;
    this.stopped.delete(resolved);
    const existing = this.connections.get(resolved);
    if (existing) await this.disposeConnection(existing);
    if (definition.disabled) {
      this.setIdleConnection(definition, "disabled");
      return this.snapshot();
    }
    this.setConnecting(definition);
    const parent = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal;
    await this.connect(definition, parent);
    if (parent.aborted && definition.source.kind === "clai-builtin") {
      const state = this.connections.get(resolved);
      if (state) await this.disposeConnection(state);
      this.connections.delete(resolved);
    }
    return this.snapshot();
  }

  private async prepareTransport(definition: McpServerDefinition, parent: AbortSignal): Promise<McpTransport> {
    parent.throwIfAborted();
    if (definition.source.kind !== "clai-builtin" || this.options.transportFactory) return this.createTransport(definition);
    if (definition.config.transport !== "stdio") return zapTransport(definition);
    const { signal, dispose } = withTimeout(parent, SETUP_TIMEOUT);
    try {
      const env = this.options.discovery?.env ?? process.env;
      const launch = await builtinLaunch(definition.name, definition.config, env, signal);
      signal.throwIfAborted();
      return new StdioTransport(launch, { baseEnv: {}, requestTimeoutMs: this.requestTimeoutMs });
    } finally {
      dispose();
    }
  }

  private async connect(definition: McpServerDefinition, signal = this.lifetime.signal): Promise<void> {
    const state = this.connections.get(definition.name);
    if (!state) return;
    const issue = isBurpDastServer(definition.name) ? burpDastConnectionIssue(definition.config) : undefined;
    if (issue) {
      state.status = "error";
      state.detail = issue;
      return;
    }
    let transport: McpTransport;
    try {
      transport = await this.prepareTransport(definition, signal);
    } catch (error) {
      state.status = "error";
      state.detail = this.connectionError(definition, error);
      return;
    }
    const primaryError = await this.attemptConnect(definition, state, transport, signal);
    if (!(primaryError instanceof McpTransportError)) return;
    const status = primaryError.status ?? 0;
    const fallback = this.fallbackTransportFor(definition, status);
    if (!fallback) return;
    const fallbackError = await this.attemptConnect(definition, state, fallback, signal);
    if (fallbackError !== undefined) return;
    const note = `primary ${definition.config.transport} transport failed with ${status}; connected via ${fallback.kind} fallback`;
    state.detail = [state.detail, note].filter(Boolean).join(" · ");
  }

  private fallbackTransportFor(
    definition: McpServerDefinition,
    status: number,
  ): McpTransport | undefined {
    if (this.options.transportFactory || definition.source.kind === "clai-builtin" || isBurpDastServer(definition.name)) return undefined;
    if (![400, 404, 405, 410, 415].includes(status)) return undefined;
    const config = definition.config;
    if (config.transport === "stdio" || config.protocolVersion === MCP_STATELESS_PROTOCOL_VERSION) return undefined;
    const alternate: McpHttpConfig = {
      ...config,
      transport: config.transport === "sse" ? "http" : "sse",
    };
    const authProvider = this.buildAuthProvider(definition, config);
    const httpOptions: HttpTransportOptions = {
      requestTimeoutMs: config.timeoutMs ?? this.requestTimeoutMs,
      ...(authProvider ? { authProvider } : {}),
    };
    return alternate.transport === "sse"
      ? new LegacySseTransport(alternate, httpOptions)
      : new StreamableHttpTransport(alternate, httpOptions);
  }

  private protocolOptions(definition: McpServerDefinition): McpClientOptions {
    const { protocolVersion } = definition.config;
    const { requestElicitation } = this.options;
    return {
      ...(protocolVersion ? { protocolVersion } : {}),
      ...(requestElicitation
        ? { elicit: (request) => requestElicitation({ ...request, serverName: definition.name }) }
        : {}),
    };
  }

  private async attemptConnect(
    definition: McpServerDefinition,
    state: ConnectionState,
    transport: McpTransport,
    parent: AbortSignal,
  ): Promise<unknown> {
    let client: McpClient | undefined;
    const timeoutMs = definition.config.connectTimeoutMs ?? this.connectTimeoutMs;
    const { signal, dispose } = withTimeout(parent, timeoutMs);
    const burpDast = isBurpDastServer(definition.name);
    state.authRequired = false;
    try {
      const managed = burpDast || definition.source.kind === "clai-builtin";
      const roots = managed ? undefined : () => [
        { uri: pathToFileURL(this.options.discovery?.workspaceFolder ?? safeCwd()).href },
      ];
      client = new McpClient(transport, { roots, ...this.protocolOptions(definition), ...this.options.clientOptions });
      client.onToolsChanged(() => this.scheduleCatalogRefresh(state));
      const init = await awaitMcpOperation(
        client.initialize({
          timeoutMs,
          signal,
        }),
        signal,
      );
      state.client = client;
      state.serverInfo = managed ? undefined : init.serverInfo;
      state.instructions = managed ? undefined : redactSecrets(init.instructions ?? "", this.mergedSecrets(definition));
      state.protocolVersion = init.protocolVersion;
      try {
        this.applyCatalog(state, await client.listTools({ timeoutMs, signal }));
      } catch (error) {
        state.status = "degraded";
        state.authRequired = isUnauthorized(error);
        state.tools = [];
        state.detail = this.connectionError(definition, error);
      }
    } catch (error) {
      state.status = "error";
      state.authRequired = isUnauthorized(error);
      state.tools = [];
      state.detail = this.connectionError(definition, error);
      if (client) await client.close().catch(() => undefined);
      state.client = undefined;
      return error;
    } finally {
      dispose();
    }
    return undefined;
  }

  private connectionError(definition: McpServerDefinition, error: unknown): string {
    if (!(error instanceof McpTransportError)) return describeError(error, this.mergedSecrets(definition));
    if (definition.source.kind === "clai-builtin" && definition.name === "zap" && definition.config.transport === "http") {
      const issue = zapConnectionIssue(definition.config.url, error);
      if (issue) return issue;
    }
    if (isBurpDastServer(definition.name) && error.status) {
      if (error.status === 401 || error.status === 403) {
        return `Burp Suite DAST returned HTTP ${error.status}. Check the API key and its read permissions, then reconnect.`;
      }
      return `Burp Suite DAST returned HTTP ${error.status} at /mcp/v1.`;
    }
    return describeError(error, this.mergedSecrets(definition));
  }

  private applyCatalog(state: ConnectionState, descriptors: readonly McpToolDescriptor[]): void {
    state.tools = this.catalogTools(state.definition, descriptors);
    const restricted = isBurpDastServer(state.definition.name) || state.definition.source.kind === "clai-builtin";
    const empty = restricted && state.tools.length === 0;
    state.status = empty ? "degraded" : "ready";
    state.detail = empty ? this.emptyCatalogDetail(state.definition) : undefined;
  }

  private emptyCatalogDetail(definition: McpServerDefinition): string {
    if (isBurpDastServer(definition.name)) return "No supported read-only Burp Suite DAST reporting tools were advertised.";
    return `No supported ${definition.name} tools were advertised. Check the installed version and reconnect.`;
  }

  private catalogTools(
    definition: McpServerDefinition,
    descriptors: readonly McpToolDescriptor[],
  ): McpToolMetadata[] {
    const burpDast = isBurpDastServer(definition.name);
    const secrets = this.mergedSecrets(definition);
    const unique = new Map<string, McpToolDescriptor>();
    for (const tool of descriptors) {
      if (definition.toolSelection !== "all" && !definition.toolSelection.includes(tool.name))
        continue;
      if (burpDast && !isBurpDastReportingTool(tool, secrets)) continue;
      if (!unique.has(tool.name)) unique.set(tool.name, tool);
    }
    const selected = [...unique.values()].sort((left, right) => left.name.localeCompare(right.name))
      .map(tool => redactToolDocumentation(tool, secrets));
    const allocated = allocateWireNames(
      selected.map((tool) => ({
        serverName: definition.name,
        toolName: tool.name,
      })),
    );
    const tools = selected.map(tool => toToolMetadata(
      definition.name, tool, allocated.get(toolIdentity(definition.name, tool.name))!,
    ));
    return applyDiscoveryPolicy(tools, definition.config.discoveryPolicy);
  }

  private reconcileToolNames(): void {
    const all = [...this.connections.values()].flatMap((state) =>
      state.status === "ready"
        ? state.tools.map((tool) => ({
            serverName: tool.serverName,
            toolName: tool.toolName,
          }))
        : [],
    );
    const allocated = allocateWireNames(all);
    for (const state of this.connections.values()) {
      state.tools = state.tools.map((tool) => {
        const canonicalName = canonicalToolName(tool.serverName, tool.toolName);
        const wireName =
          allocated.get(toolIdentity(tool.serverName, tool.toolName)) ?? tool.wireName;
        return canonicalName === tool.canonicalName && wireName === tool.wireName
          ? tool
          : { ...tool, canonicalName, wireName };
      });
    }
  }

  private scheduleCatalogRefresh(state: ConnectionState): void {
    if (this.closed) return;
    if (this.catalogRefreshes.has(state)) {
      this.dirtyCatalogs.add(state);
      return;
    }
    this.catalogRefreshes.add(state);
    void this.enqueue(async () => {
      if (this.closed || this.connections.get(state.definition.name) !== state || !state.client)
        return;
      this.dirtyCatalogs.delete(state);
      try {
        this.applyCatalog(state, await state.client.listTools({
          timeoutMs: state.definition.config.connectTimeoutMs ?? this.connectTimeoutMs,
          signal: this.lifetime.signal,
        }));
      } catch (error) {
        if (isBurpDastServer(state.definition.name)) this.applyCatalog(state, []);
        state.detail = `Tool catalog refresh failed: ${this.connectionError(state.definition, error)}`;
      }
      const snapshot = this.snapshot();
      for (const listener of this.listeners) listener(snapshot);
    })
      .catch(() => undefined)
      .finally(() => {
        this.catalogRefreshes.delete(state);
        if (
          this.dirtyCatalogs.delete(state) &&
          !this.closed &&
          this.connections.get(state.definition.name) === state
        )
          this.scheduleCatalogRefresh(state);
      });
  }

  private async disposeConnection(state: ConnectionState): Promise<void> {
    const client = state.client;
    state.client = undefined;
    if (client) await client.close().catch(() => undefined);
  }

  async closeAll(): Promise<void> {
    this.closed = true;
    this.lifetime.abort(new McpTransportError("closed", "MCP manager closed."));
    await this.enqueue(() => this.disposeAll());
    this.listeners.clear();
  }

  private async disposeAll(): Promise<void> {
    const states = [...this.connections.values()];
    this.connections.clear();
    this.stopped.clear();
    await Promise.all(states.map((state) => this.disposeConnection(state)));
  }

  snapshot(): McpSnapshot {
    this.reconcileToolNames();
    const statuses: McpServerStatus[] = [];
    const tools: McpToolMetadata[] = [];
    const byCanonical = new Map<string, McpToolMetadata>();
    const byWire = new Map<string, McpToolMetadata>();
    const ordered = [...this.connections.values()].sort((a, b) =>
      a.definition.name.localeCompare(b.definition.name),
    );
    for (const state of ordered) {
      statuses.push(this.toStatus(state));
      if (state.status === "ready") {
        for (const tool of state.tools) {
          if (byCanonical.has(tool.canonicalName)) continue;
          byCanonical.set(tool.canonicalName, tool);
          byWire.set(tool.wireName, tool);
          tools.push(tool);
        }
      }
    }
    const snapshot: McpSnapshot = {
      createdAt: Date.now(),
      statuses: Object.freeze(statuses),
      available: Object.freeze(this.availableBuiltins()),
      tools: Object.freeze(tools),
      toolsByCanonicalName: byCanonical,
      toolsByWireName: byWire,
      shadowed: this.discovery.shadowed as readonly McpShadowedServer[],
      invalid: this.discovery.invalid as readonly McpInvalidServer[],
      unreadable: this.discovery.unreadable ?? [],
    };
    return Object.freeze(snapshot);
  }

  private availableBuiltins(): McpServerStatus[] {
    if (this.closed) return [];
    return this.discovery.servers
      .filter(({ source, name }) => source.kind === "clai-builtin" && !this.connections.has(name))
      .map(({ name, config, source, signature }) => ({
        name, source, signature, transport: config.transport, toolCount: 0, status: "available",
        detail: name === "zap" ? "connects on selection; requires the ZAP MCP Integration add-on"
          : "starts on selection; first use may download verified dependencies",
      }));
  }

  private toStatus(state: ConnectionState): McpServerStatus {
    const base = {
      name: state.definition.name,
      status: state.status,
      transport: state.definition.config.transport,
      source: state.definition.source,
      toolCount: state.tools.length,
      signature: state.definition.signature,
    };
    return {
      ...base,
      ...(state.detail !== undefined ? { detail: state.detail } : {}),
      ...(state.authRequired ? { authRequired: true } : {}),
      ...(state.serverInfo !== undefined ? { serverInfo: state.serverInfo } : {}),
      ...(state.instructions ? { instructions: state.instructions } : {}),
      ...(state.protocolVersion !== undefined ? { protocolVersion: state.protocolVersion } : {}),
    };
  }

  getTool(name: string): McpToolMetadata | undefined {
    this.reconcileToolNames();
    for (const state of this.connections.values()) {
      if (state.status !== "ready") continue;
      const found = state.tools.find(
        (tool) => tool.canonicalName === name || tool.wireName === name,
      );
      if (found) return found;
    }
    return undefined;
  }

  listTools(): McpToolMetadata[] {
    return this.snapshot().tools.slice();
  }

  private recoverConnection(serverName: string, client: McpClient): Promise<McpSnapshot> {
    const pending = this.recoveries.get(serverName);
    if (pending) return pending;
    if (this.connections.get(serverName)?.client !== client)
      return Promise.resolve(this.snapshot());
    const recovery = this.reconnect(serverName).then((snapshot) => {
      for (const listener of this.listeners) listener(snapshot);
      return snapshot;
    });
    this.recoveries.set(serverName, recovery);
    void recovery
      .finally(() => {
        if (this.recoveries.get(serverName) === recovery) this.recoveries.delete(serverName);
      })
      .catch(() => undefined);
    return recovery;
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    options: McpRequestOptions = {},
  ): Promise<McpNormalizedResult> {
    const tool = this.getTool(name);
    if (!tool) {
      throw new McpTransportError("protocol", `Unknown MCP tool "${name}".`);
    }
    const state = this.connections.get(tool.serverName);
    if (!state || !state.client || state.status !== "ready") {
      throw new McpTransportError("closed", `MCP server "${tool.serverName}" is not ready.`);
    }
    const timeoutMs = options.timeoutMs ?? state.definition.config.timeoutMs ?? this.requestTimeoutMs;
    const parent = options.signal ?? this.lifetime.signal;
    const { signal, dispose } = withTimeout(
      AbortSignal.any([parent, this.lifetime.signal]),
      timeoutMs,
    );
    try {
      const request = { ...options, signal, timeoutMs: 0 };
      return await awaitMcpOperation(this.callConnectedTool(tool, args, state.client, request), signal);
    } finally {
      dispose();
    }
  }

  private async callConnectedTool(
    tool: McpToolMetadata,
    args: Record<string, unknown>,
    client: McpClient,
    options: McpRequestOptions & { readonly signal: AbortSignal },
  ): Promise<McpNormalizedResult> {
    const { signal } = options;
    try {
      return await client.callTool(tool.toolName, args, options);
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof McpTransportError)) throw error;
      const recovery = this.toolRecoveryKind(tool, client, error);
      if (!recovery) throw error;
      await awaitMcpOperation(this.recoverConnection(tool.serverName, client), signal);
      if (recovery === "transient" && !tool.readOnly && !tool.idempotent) throw error;
      signal.throwIfAborted();
      return this.replayClient(tool, error).callTool(tool.toolName, args, options);
    }
  }

  private toolRecoveryKind(
    tool: McpToolMetadata,
    client: McpClient,
    error: McpTransportError,
  ): "expired" | "transient" | undefined {
    if (this.closed || this.stopped.has(tool.serverName)) return undefined;
    if (error.status === 404 && client.getSessionId() !== undefined) return "expired";
    const transient =
      ["closed", "network"].includes(error.kind) && (error.status ?? 500) >= 500;
    return transient ? "transient" : undefined;
  }

  private replayClient(tool: McpToolMetadata, error: McpTransportError): McpClient {
    const current = this.connections.get(tool.serverName);
    const replacement = this.getTool(tool.canonicalName);
    if (!current || !current.client || current.status !== "ready" || !replacement) throw error;
    if (
      replacement.readOnly !== tool.readOnly ||
      replacement.idempotent !== tool.idempotent ||
      replacement.destructive !== tool.destructive ||
      replacement.openWorld !== tool.openWorld ||
      JSON.stringify(replacement.inputSchema) !== JSON.stringify(tool.inputSchema)
    )
      throw error;
    return current.client;
  }

  async login(serverName: string): Promise<McpLoginOutcome> {
    const definition = this.findDefinition(serverName);
    if (!definition) {
      return { ok: false, detail: `Unknown MCP server "${serverName}".` };
    }
    const resolved = definition.name;
    if (isBurpDastServer(resolved)) {
      return { ok: false, detail: "Burp Suite DAST uses an API key. Set it up with /mcp add burp-dast." };
    }
    const config = definition.config;
    if (config.transport === "stdio") {
      return {
        ok: false,
        detail: `MCP server "${resolved}" is stdio and uses environment credentials, not OAuth login.`,
      };
    }
    const provider = this.authProviders.get(resolved) ?? this.buildAuthProvider(definition, config);
    try {
      const ok = await provider.onUnauthorized(undefined, {
        interactive: true,
        signal: this.lifetime.signal,
      });
      return ok
        ? { ok: true, detail: `Authenticated MCP server ${resolved}.` }
        : {
            ok: false,
            detail: `MCP server "${resolved}" does not use OAuth (or authorization was declined).`,
          };
    } catch (error) {
      return {
        ok: false,
        detail: describeError(error, this.mergedSecrets(definition)),
        ...(error instanceof McpSignInError ? { need: error.need } : {}),
      };
    }
  }
}

function isUnauthorized(error: unknown): boolean {
  return error instanceof McpSignInError || (error instanceof McpTransportError && error.status === 401);
}

function describeError(error: unknown, secretValues: readonly string[] = []): string {
  const text =
    error instanceof McpTransportError
      ? `${error.kind}: ${error.message}`
      : error instanceof Error
        ? error.message
        : String(error);
  return redactSecrets(text, secretValues);
}
