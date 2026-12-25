import { randomUUID } from "node:crypto";
import { VERSION } from "../version.generated.js";
import { answerInputRequired, isRecord, readInputRequired, type McpElicitationHandler } from "./elicitation.js";
import { createNotification, createRequest, JsonRpcError, resultOrThrow } from "./jsonrpc.js";
import { normalizeToolResult, parseToolDescriptor } from "./results.js";
import type { McpTransport } from "./transport.js";
import { awaitMcpOperation, McpTransportError, withTimeout } from "./transport.js";
import {
  MCP_CLIENT_NAME,
  MCP_PROTOCOL_VERSION,
  MCP_STATELESS_PROTOCOL_VERSION,
  MCP_SUPPORTED_PROTOCOL_VERSIONS,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type McpInitializeResult,
  type McpNormalizedResult,
  type McpRequestOptions,
  type McpServerInfo,
  type McpToolDescriptor,
} from "./types.js";

const MAX_TOOL_PAGES = 100;
const MAX_INPUT_ROUNDS = 8;
const PROGRESS_INTERVAL_MS = 250;
const META_PREFIX = "io.modelcontextprotocol/";

export interface McpClientOptions {
  readonly clientName?: string | undefined;
  readonly clientVersion?: string | undefined;
  readonly protocolVersion?: string | undefined;
  readonly capabilities?: Readonly<Record<string, unknown>> | undefined;
  readonly roots?: (() => readonly { uri: string; name?: string }[]) | undefined;
  readonly handleRequest?: ((request: JsonRpcRequest) => Promise<unknown>) | undefined;
  readonly elicit?: McpElicitationHandler | undefined;
}

export class McpClient {
  private initialized = false;
  private serverProtocolVersion: string | undefined;
  private serverInfo: McpServerInfo | undefined;
  private serverCapabilities: Readonly<Record<string, unknown>> = {};
  private readonly toolListeners = new Set<() => void>();
  private readonly progressListeners = new Map<string, (progress: number, message: string) => void>();

  constructor(
    private readonly transport: McpTransport,
    private readonly options: McpClientOptions = {},
  ) {
    transport.setHandlers?.({
      request: (request) => this.handleRequest(request),
      notification: (notification) => {
        if (notification.method === "notifications/tools/list_changed") {
          for (const listener of this.toolListeners) listener();
        }
        if (notification.method === "notifications/progress") this.reportProgress(notification.params);
      },
    });
  }

  private reportProgress(params: unknown): void {
    if (typeof params !== "object" || params === null) return;
    const { progressToken, progress, message } = params as Record<string, unknown>;
    if (typeof progressToken === "string" && typeof progress === "number" && Number.isFinite(progress) &&
        typeof message === "string" && message.length > 0) {
      this.progressListeners.get(progressToken)?.(progress, message);
    }
  }

  onToolsChanged(listener: () => void): () => void {
    this.toolListeners.add(listener);
    return () => this.toolListeners.delete(listener);
  }

  private async handleRequest(request: JsonRpcRequest): Promise<JsonRpcResponse> {
    try {
      let result: unknown;
      if (request.method === "ping") result = {};
      else if (request.method === "roots/list" && this.options.roots)
        result = { roots: this.options.roots() };
      else if (this.options.handleRequest) result = await this.options.handleRequest(request);
      else
        throw new JsonRpcError({
          code: -32601,
          message: `Unsupported MCP client method: ${request.method}`,
        });
      return { jsonrpc: "2.0", id: request.id, result };
    } catch (error) {
      return {
        jsonrpc: "2.0",
        id: request.id,
        error: {
          code: error instanceof JsonRpcError ? error.code : -32603,
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }

  getServerInfo(): McpServerInfo | undefined {
    return this.serverInfo;
  }

  getProtocolVersion(): string | undefined {
    return this.serverProtocolVersion;
  }

  getSessionId(): string | undefined {
    return this.transport.sessionId();
  }

  getCapabilities(): Readonly<Record<string, unknown>> {
    return this.serverCapabilities;
  }

  private get stateless(): boolean {
    return this.options.protocolVersion === MCP_STATELESS_PROTOCOL_VERSION;
  }

  private get clientInfo(): McpServerInfo {
    return {
      name: this.options.clientName ?? MCP_CLIENT_NAME,
      version: this.options.clientVersion ?? VERSION,
    };
  }

  private requestParams(params: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
    if (!this.stateless) return params;
    return {
      ...params,
      _meta: {
        ...(isRecord(params?._meta) ? params._meta : {}),
        [`${META_PREFIX}protocolVersion`]: MCP_STATELESS_PROTOCOL_VERSION,
        [`${META_PREFIX}clientInfo`]: this.clientInfo,
        [`${META_PREFIX}clientCapabilities`]: {
          ...(this.options.elicit ? { elicitation: { form: {} } } : {}),
          ...this.options.capabilities,
        },
      },
    };
  }

  private async send(
    method: string,
    params: Record<string, unknown> | undefined,
    options: McpRequestOptions,
  ): Promise<unknown> {
    return resultOrThrow(await this.transport.request(createRequest(0, method, this.requestParams(params)), options));
  }

  private async discover(options: McpRequestOptions): Promise<McpInitializeResult> {
    this.transport.setProtocolVersion(MCP_STATELESS_PROTOCOL_VERSION);
    const result = await this.send("server/discover", undefined, options);
    if (!isRecord(result)) throw new McpTransportError("protocol", "MCP server/discover returned no result object.");
    const { supportedVersions } = result;
    if (Array.isArray(supportedVersions) && !supportedVersions.includes(MCP_STATELESS_PROTOCOL_VERSION)) {
      throw new McpTransportError("protocol", `MCP server does not support protocol version ${MCP_STATELESS_PROTOCOL_VERSION}.`);
    }
    const meta = isRecord(result._meta) ? result._meta : {};
    const parsed = this.parseInitialize({
      serverInfo: meta[`${META_PREFIX}serverInfo`],
      ...result,
      protocolVersion: MCP_STATELESS_PROTOCOL_VERSION,
    });
    this.serverProtocolVersion = parsed.protocolVersion;
    this.serverCapabilities = parsed.capabilities;
    this.serverInfo = parsed.serverInfo;
    this.initialized = true;
    return parsed;
  }

  async initialize(options: McpRequestOptions = {}): Promise<McpInitializeResult> {
    await this.transport.start(options);
    if (this.stateless) return this.discover(options);
    const protocolVersion = this.options.protocolVersion ?? MCP_PROTOCOL_VERSION;
    const params = {
      protocolVersion,
      capabilities: {
        ...(this.options.roots ? { roots: {} } : {}),
        ...this.options.capabilities,
      },
      clientInfo: this.clientInfo,
    };
    const response = await this.transport.request(createRequest(0, "initialize", params), options);
    const result = resultOrThrow(response);
    const parsed = this.parseInitialize(result);
    if (
      !MCP_SUPPORTED_PROTOCOL_VERSIONS.some((version) => version === parsed.protocolVersion) &&
      parsed.protocolVersion !== protocolVersion
    ) {
      throw new McpTransportError(
        "protocol",
        `MCP server selected unsupported protocol version ${parsed.protocolVersion}.`,
      );
    }
    this.serverProtocolVersion = parsed.protocolVersion;
    this.serverCapabilities = parsed.capabilities;
    if (parsed.serverInfo) this.serverInfo = parsed.serverInfo;
    this.transport.setProtocolVersion(parsed.protocolVersion);
    await this.transport.notify(createNotification("notifications/initialized"), options);
    this.initialized = true;
    const tools = parsed.capabilities.tools as { listChanged?: boolean } | undefined;
    if (tools?.listChanged) this.transport.listen?.();
    return parsed;
  }

  private parseInitialize(result: unknown): McpInitializeResult {
    if (typeof result !== "object" || result === null) {
      throw new McpTransportError("protocol", "MCP initialize returned no result object.");
    }
    const record = result as Record<string, unknown>;
    const protocolVersion =
      typeof record.protocolVersion === "string" ? record.protocolVersion : MCP_PROTOCOL_VERSION;
    const capabilities =
      typeof record.capabilities === "object" && record.capabilities !== null
        ? (record.capabilities as Record<string, unknown>)
        : {};
    const parsed: {
      protocolVersion: string;
      capabilities: Record<string, unknown>;
      serverInfo?: McpServerInfo;
      instructions?: string;
    } = { protocolVersion, capabilities };
    if (typeof record.serverInfo === "object" && record.serverInfo !== null) {
      const info = record.serverInfo as Record<string, unknown>;
      parsed.serverInfo = {
        name: typeof info.name === "string" ? info.name : "unknown",
        version: typeof info.version === "string" ? info.version : "0.0.0",
      };
    }
    if (typeof record.instructions === "string") parsed.instructions = record.instructions;
    return parsed;
  }

  async listTools(options: McpRequestOptions = {}): Promise<McpToolDescriptor[]> {
    this.assertInitialized();
    const { signal, dispose } = withTimeout(options.signal, options.timeoutMs ?? 60_000);
    try {
      const tools: McpToolDescriptor[] = [];
      const cursors = new Set<string>();
      let cursor: string | undefined;
      for (let page = 0; page < MAX_TOOL_PAGES; page++) {
        const params = cursor === undefined ? undefined : { cursor };
        const result = await awaitMcpOperation(this.send("tools/list", params, { ...options, signal }), signal);
        const record =
          typeof result === "object" && result !== null ? (result as Record<string, unknown>) : {};
        if (!Array.isArray(record.tools))
          throw new McpTransportError("protocol", "MCP tools/list returned no tools array.");
        const rawTools = record.tools;
        for (const entry of rawTools) {
          const descriptor = parseToolDescriptor(entry);
          if (descriptor) tools.push(descriptor);
        }
        const nextCursor = record.nextCursor;
        if (typeof nextCursor === "string" && nextCursor.length > 0) {
          if (cursors.has(nextCursor))
            throw new McpTransportError("protocol", "MCP tools/list repeated a pagination cursor.");
          cursors.add(nextCursor);
          cursor = nextCursor;
        } else {
          return tools;
        }
      }
      throw new McpTransportError(
        "too-large",
        `MCP tool catalog exceeded ${MAX_TOOL_PAGES} pages.`,
      );
    } finally {
      dispose();
    }
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    options: McpRequestOptions = {},
  ): Promise<McpNormalizedResult> {
    this.assertInitialized();
    const { onProgress, signal } = options;
    const params = { name, arguments: args };
    const token = onProgress ? randomUUID() : undefined;
    if (token && onProgress) {
      let previous = -Infinity;
      let lastReport = -Infinity;
      this.progressListeners.set(token, (progress, message) => {
        if (signal?.aborted || progress <= previous) return;
        previous = progress;
        const now = performance.now();
        if (now - lastReport < PROGRESS_INTERVAL_MS) return;
        lastReport = now;
        onProgress(message);
      });
    }
    try {
      return normalizeToolResult(await this.completeCall({
        ...params, ...(token ? { _meta: { progressToken: token } } : {}),
      }, name, options));
    } finally {
      if (token) this.progressListeners.delete(token);
    }
  }

  private async completeCall(
    params: Record<string, unknown>,
    toolName: string,
    options: McpRequestOptions,
  ): Promise<unknown> {
    const context = { toolName, signal: options.signal, elicit: this.options.elicit };
    let answers: Record<string, unknown> = {};
    for (let round = 0; round < MAX_INPUT_ROUNDS; round++) {
      const result = await this.send("tools/call", { ...params, ...answers }, options);
      const pending = this.stateless ? readInputRequired(result) : undefined;
      if (!pending) return result;
      answers = await answerInputRequired(pending, context);
    }
    throw new McpTransportError("protocol", `MCP tool ${toolName} kept asking for input after ${MAX_INPUT_ROUNDS} rounds.`);
  }

  async ping(options: McpRequestOptions = {}): Promise<void> {
    const response = await this.transport.request(createRequest(0, "ping"), options);
    resultOrThrow(response);
  }

  async close(): Promise<void> {
    this.initialized = false;
    this.toolListeners.clear();
    this.progressListeners.clear();
    await this.transport.close();
  }

  private assertInitialized(): void {
    if (!this.initialized) {
      throw new McpTransportError("protocol", "MCP client used before initialize().");
    }
  }
}
