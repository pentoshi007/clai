import { randomUUID, timingSafeEqual } from "node:crypto";
import { chmod, rm } from "node:fs/promises";
import { fixOwner } from "../os/permissions.js";
import { isIdentity, type Identity } from "../identity.js";
import { createServer, type Server, type Socket } from "node:net";
import { processIdentityTracker } from "../os/process-identity.js";
import { startPtyProcess } from "../interactive-session/transport-node-pty.js";
import { startPipeProcess } from "../interactive-session/transport-pipe.js";
import type {
  ProcessOutcome,
  TerminalDimensions,
} from "../interactive-session/types.js";
import type { SessionTransport } from "../interactive-session/transport.js";
import {
  RUNTIME_CHILD_ENV,
  RUNTIME_HOST_ENV,
  RUNTIME_SESSION_ENV,
  RUNTIME_SOCKET_ENV,
  RUNTIME_TOKEN_ENV,
  RUNTIME_VIEWS_ENV,
  decodeRuntimeHostPayload,
  reportRuntimeStartupError,
} from "./launch.js";
import { isRuntimeSocketPath, runtimeSocketPath } from "./paths.js";
import {
  JsonFrameChannel,
  readFirstFrame,
  sendFrame,
} from "./protocol.js";
import { TerminalReplayBuffer } from "./replay-buffer.js";
import { TerminalAttachOutput } from "./attach-output.js";
import { TerminalModeState } from "./terminal-modes.js";
import { parseRuntimeTerminalOptions, runtimeTerminalOptions } from "./terminal-options.js";
import { enforceIdleRuntimeCap } from "./reaper.js";
import {
  createRuntimeToken,
  deleteRuntimeMetadata,
  reapStaleRuntimeLock,
  tryAcquireRuntimeLease,
  writeRuntimeMetadata,
  type RuntimeLease,
} from "./store.js";
import {
  RUNTIME_PROTOCOL_VERSION,
  type RuntimeAuthFrame,
  type RuntimeChildFrame,
  type RuntimeClientFrame,
  type RuntimeHostFrame,
  type RuntimeHostPayload,
  type RuntimeMetadata,
  type RuntimeTerminalOptions,
} from "./types.js";

const CLIENT_BACKPRESSURE_BYTES = 1024 * 1024;
const MAX_CLIENT_OUTPUT_BYTES = 8 * 1024 * 1024;
const METADATA_DEBOUNCE_MS = 50;
const FINAL_OUTPUT_DRAIN_MS = 3_000;
const CHILD_REPAINT_TIMEOUT_MS = 5_000;
const FORCE_STOP_MS = 8_000;
const ATTACH_RESET = Buffer.from("\u001b[?1049h\u001b[H\u001b[J", "utf8");

function tokensEqual(candidate: string, expected: string): boolean {
  if (!/^[a-f0-9]{64}$/i.test(candidate) || !/^[a-f0-9]{64}$/i.test(expected)) {
    return false;
  }
  return timingSafeEqual(Buffer.from(candidate, "hex"), Buffer.from(expected, "hex"));
}

interface ActiveClient {
  readonly id: string;
  readonly control: Socket;
  channel?: JsonFrameChannel | undefined;
  terminal?: Socket | undefined;
  output?: TerminalAttachOutput | undefined;
  dimensions?: TerminalDimensions | undefined;
  inputBytes?: number | undefined;
  terminalOptions?: RuntimeTerminalOptions | undefined;
}

function errorText(error: unknown): string {
  const value = error instanceof Error ? error.message : String(error);
  return value.replace(/\s+/g, " ").trim().slice(0, 300) || "runtime host failed";
}

function authFrame(value: unknown): RuntimeAuthFrame | undefined {
  if (!value || typeof value !== "object") return undefined;
  const frame = value as Partial<RuntimeAuthFrame>;
  if (
    frame.version !== RUNTIME_PROTOCOL_VERSION ||
    frame.type !== "auth" ||
    !["probe", "client-control", "client-terminal", "child"].includes(
      String(frame.role),
    ) ||
    typeof frame.token !== "string" ||
    (frame.columns !== undefined && typeof frame.columns !== "number") ||
    (frame.rows !== undefined && typeof frame.rows !== "number") ||
    (frame.supportsRepaint !== undefined &&
      typeof frame.supportsRepaint !== "boolean") ||
    (frame.independentViews !== undefined && typeof frame.independentViews !== "boolean") ||
    (frame.terminal !== undefined && !parseRuntimeTerminalOptions(frame.terminal))
  ) {
    return undefined;
  }
  return frame as RuntimeAuthFrame;
}

function terminalDimensions(
  columnsValue: unknown,
  rowsValue: unknown,
): TerminalDimensions | undefined {
  if (
    typeof columnsValue !== "number" ||
    !Number.isFinite(columnsValue) ||
    typeof rowsValue !== "number" ||
    !Number.isFinite(rowsValue)
  ) {
    return undefined;
  }
  const columns = Math.floor(columnsValue);
  const rows = Math.floor(rowsValue);
  if (columns < 20 || columns > 1_000 || rows < 5 || rows > 500) {
    return undefined;
  }
  return { columns, rows };
}

function dimensionsOf(value: RuntimeClientFrame): TerminalDimensions | undefined {
  if (value.type !== "resize") return undefined;
  return terminalDimensions(value.columns, value.rows);
}

export async function resizeRuntimeTransport(
  transport: Pick<SessionTransport, "resize"> | undefined,
  dimensions: TerminalDimensions,
): Promise<boolean> {
  if (!transport?.resize) return true;
  try {
    await transport.resize(dimensions);
    return true;
  } catch {
    return false;
  }
}

function clientFrame(value: unknown): RuntimeClientFrame | undefined {
  if (!value || typeof value !== "object") return undefined;
  const frame = value as Partial<RuntimeClientFrame>;
  if (frame.type === "ping" || frame.type === "detach" || frame.type === "claim-input") {
    return frame as RuntimeClientFrame;
  }
  if (
    frame.type === "input" &&
    typeof frame.data === "string" &&
    frame.data.length > 0 &&
    frame.data.length <= 44 * 1024 &&
    frame.data.length % 4 === 0 &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(frame.data)
  ) {
    return frame as RuntimeClientFrame;
  }
  if (
    frame.type === "resize" &&
    typeof frame.columns === "number" &&
    typeof frame.rows === "number"
  ) {
    return frame as RuntimeClientFrame;
  }
  return undefined;
}

function childFrame(value: unknown): RuntimeChildFrame | undefined {
  if (!value || typeof value !== "object") return undefined;
  const frame = value as Partial<RuntimeChildFrame>;
  if (frame.type === "minimise" || frame.type === "view-closed" || frame.type === "view-output") {
    if (frame.clientId !== undefined && (typeof frame.clientId !== "string" || !frame.clientId || frame.clientId.length > 128)) return undefined;
    if (frame.type !== "minimise" && !frame.clientId) return undefined;
    if (frame.type === "view-output" && (typeof frame.data !== "string" || !frame.data || frame.data.length > 44 * 1024 || frame.data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(frame.data))) return undefined;
    return frame as RuntimeChildFrame;
  }
  if (
    frame.type === "repaint-result" &&
    typeof frame.requestId === "string" &&
    frame.requestId.length > 0 &&
    frame.requestId.length <= 128 &&
    typeof frame.accepted === "boolean"
  ) {
    return frame as RuntimeChildFrame;
  }
  if (
    frame.type === "exiting" &&
    typeof frame.exitCode === "number" &&
    Number.isSafeInteger(frame.exitCode)
  ) {
    return frame as RuntimeChildFrame;
  }
  if (
    frame.type === "switch" &&
    typeof frame.sessionId === "string" &&
    typeof frame.closeCurrent === "boolean" &&
    (frame.fresh === undefined || typeof frame.fresh === "boolean")
  ) {
    return frame as RuntimeChildFrame;
  }
  if (
    frame.type === "status" &&
    typeof frame.sessionId === "string" &&
    frame.sessionId.length <= 256 &&
    typeof frame.cwd === "string" &&
    frame.cwd.length <= 4096 &&
    typeof frame.busy === "boolean" &&
    (frame.active === undefined || typeof frame.active === "boolean") &&
    (frame.empty === undefined || typeof frame.empty === "boolean") &&
    (frame.identity === undefined || isIdentity(frame.identity)) &&
    (frame.title === undefined ||
      (typeof frame.title === "string" && frame.title.length <= 256))
  ) {
    return frame as RuntimeChildFrame;
  }
  return undefined;
}

function listen(server: Server, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(path);
  });
}

function closeServer(server: Server | undefined): Promise<void> {
  if (!server?.listening) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, 1_000);
    timer.unref?.();
    server.close(finish);
  });
}

export class SessionRuntimeHost {
  private readonly token = createRuntimeToken();
  private readonly replay = new TerminalReplayBuffer();
  private readonly terminalModes = new TerminalModeState();
  private readonly startedAt = new Date().toISOString();
  private sessionId: string;
  private cwd: string;
  private socketPath: string;
  private title: string | undefined;
  private identity: Identity | undefined;
  private busy = true;
  private active = true;
  private attached = false;
  private everAttached = false;
  private keptDetached = false;
  private empty = false;
  private phase: RuntimeMetadata["phase"] = "starting";
  private error: string | undefined;
  private lease: RuntimeLease | undefined;
  private hostIdentity: string | undefined;
  private server: Server | undefined;
  private readonly connections = new Set<Socket>();
  private transport: SessionTransport | undefined;
  private client: ActiveClient | undefined;
  private readonly clients = new Map<string, ActiveClient>();
  private readonly pendingClients = new Map<string, ActiveClient>();
  private childSocket: Socket | undefined;
  private childChannel: JsonFrameChannel | undefined;
  private childSupportsRepaint = false;
  private childIndependentViews = false;
  private resolveChildReady: (() => void) | undefined;
  private readonly childReady = new Promise<void>((resolve) => { this.resolveChildReady = resolve; });
  private readonly repaintRequests = new Map<
    string,
    (accepted: boolean) => void
  >();
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private forceTimer: ReturnType<typeof setTimeout> | undefined;
  private livenessTimer: ReturnType<typeof setTimeout> | undefined;
  private livenessMisses = 0;
  private expectedExitCode: number | undefined;
  private metadataTimer: ReturnType<typeof setTimeout> | undefined;
  private metadataDirty = false;
  private readonly outputDrains = new Map<Socket, () => void>();
  private metadataWrites: Promise<void> = Promise.resolve();
  private inputWrites: Promise<unknown> = Promise.resolve();
  private resizeWrites: Promise<boolean> = Promise.resolve(true);
  private currentDimensions: TerminalDimensions | undefined;
  private statusWrites: Promise<unknown> = Promise.resolve();
  private closing = false;
  private cleaning = false;
  private exitOutcome: ProcessOutcome | undefined;
  private resolveExit: ((outcome: ProcessOutcome) => void) | undefined;
  private readonly exitPromise = new Promise<ProcessOutcome>((resolve) => {
    this.resolveExit = resolve;
  });
  private readonly signalHandlers = new Map<NodeJS.Signals, () => void>();

  constructor(private readonly payload: RuntimeHostPayload) {
    this.sessionId = payload.sessionId;
    this.cwd = payload.cwd;
    this.socketPath = runtimeSocketPath(payload.sessionId);
  }

  async run(): Promise<void> {
    this.lease = await tryAcquireRuntimeLease(this.sessionId);
    if (!this.lease && (await reapStaleRuntimeLock(this.sessionId))) {
      this.lease = await tryAcquireRuntimeLease(this.sessionId);
    }
    if (!this.lease) return;
    try {
      this.hostIdentity = await processIdentityTracker.captureAsync(process.pid);
      await this.startServer();
      await this.writeMetadataNow();
      this.installSignals();
      await this.startChild();
      this.phase = "running";
      await this.writeMetadataNow();
      const outcome = await this.exitPromise;
      this.exitOutcome = outcome;
      await this.flushTerminalOutput();
      this.broadcastFrame({
        type: "exit",
        exitCode: outcome.exitCode ?? 1,
        ...(outcome.signal ? { signal: outcome.signal } : {}),
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
    } catch (error) {
      this.phase = "failed";
      this.error = errorText(error);
      reportRuntimeStartupError(error);
      await this.writeMetadataNow().catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 1_500));
    } finally {
      await this.cleanup();
    }
  }

  private async startServer(): Promise<void> {
    if (process.platform !== "win32" && isRuntimeSocketPath(this.socketPath)) {
      await rm(this.socketPath, { force: true }).catch(() => undefined);
    }
    const server = createServer((socket) => void this.accept(socket));
    this.server = server;
    await listen(server, this.socketPath);
    if (process.platform !== "win32") {
      await fixOwner(this.socketPath);
      await chmod(this.socketPath, 0o600).catch(() => undefined);
    }
  }

  private async startChild(): Promise<void> {
    const env = { ...process.env };
    delete env[RUNTIME_HOST_ENV];
    env[RUNTIME_CHILD_ENV] = "1";
    env[RUNTIME_SOCKET_ENV] = this.socketPath;
    env[RUNTIME_TOKEN_ENV] = this.token;
    env[RUNTIME_SESSION_ENV] = this.sessionId;
    if (this.payload.independentViews) env[RUNTIME_VIEWS_ENV] = "1";
    else delete env[RUNTIME_VIEWS_ENV];
    const request = {
      file: this.payload.launch.file,
      args: this.payload.launch.args,
      cwd: this.payload.cwd,
      env,
    };
    const result = this.payload.independentViews
      ? await startPipeProcess(request)
      : await startPtyProcess({
          ...request,
          dimensions: {
            columns: this.payload.columns,
            rows: this.payload.rows,
          },
        });
    this.transport = result.transport;
    this.transport.onOutput((event) => this.publishOutput(event.bytes));
    this.transport.onExit((outcome) => {
      if (this.exitOutcome) return;
      this.resolveChildReady?.();
      this.resolveExit?.(outcome);
    });
    this.armChildLiveness();
  }

  private armChildLiveness(): void {
    if (this.exitOutcome || !this.transport) return;
    this.livenessTimer = setTimeout(() => {
      this.livenessTimer = undefined;
      void this.checkChildLiveness();
    }, 500);
    this.livenessTimer.unref?.();
  }

  private async checkChildLiveness(): Promise<void> {
    const transport = this.transport;
    if (!transport || this.exitOutcome || this.cleaning) return;
    const comparison = await processIdentityTracker.compareAsync(transport.pid, transport.identity, { refresh: false }).catch(() => "unknown");
    if (this.exitOutcome || this.cleaning) return;
    const provenDead = comparison === "gone" || comparison === "mismatch";
    this.livenessMisses = provenDead ? this.livenessMisses + 1 : 0;
    if (this.livenessMisses >= 2) {
      this.resolveExit?.({ endedAt: Date.now(), exitCode: this.expectedExitCode ?? 1 });
      return;
    }
    this.armChildLiveness();
  }

  private async accept(socket: Socket): Promise<void> {
    this.connections.add(socket);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => this.connections.delete(socket));
    socket.setNoDelay(true);
    try {
      const first = await readFirstFrame(socket);
      const auth = authFrame(first.value);
      if (!auth || !tokensEqual(auth.token, this.token)) {
        sendFrame(socket, {
          version: RUNTIME_PROTOCOL_VERSION,
          type: "error",
          message: "authentication failed",
        });
        socket.end();
        return;
      }
      if (auth.role === "probe") {
        this.acknowledge(socket);
        socket.end();
        return;
      }
      if (auth.role === "client-control") {
        this.acceptClientControl(socket, auth, first.rest);
        return;
      }
      if (auth.role === "client-terminal") {
        const hasDimensions =
          auth.columns !== undefined || auth.rows !== undefined;
        const dimensions = terminalDimensions(auth.columns, auth.rows);
        if (hasDimensions && !dimensions) {
          socket.destroy();
          return;
        }
        await this.acceptClientTerminal(socket, auth, first.rest, dimensions);
        return;
      }
      this.acceptChild(socket, auth, first.rest);
    } catch {
      socket.destroy();
    }
  }

  private acknowledge(socket: Socket): void {
    sendFrame(socket, {
      version: RUNTIME_PROTOCOL_VERSION,
      type: "ack",
      sessionId: this.sessionId,
      sharedInput: true,
      ...(this.payload.independentViews ? { independentViews: true } : {}),
    });
  }

  private acceptClientControl(
    socket: Socket,
    auth: RuntimeAuthFrame,
    rest: Buffer,
  ): void {
    const clientId = auth.clientId?.trim();
    if (!clientId || clientId.length > 128) {
      socket.destroy();
      return;
    }
    if (this.pendingClients.size + this.clients.size >= 16 || this.clients.has(clientId) || this.pendingClients.has(clientId)) {
      socket.destroy();
      return;
    }
    const client: ActiveClient = { id: clientId, control: socket };
    this.pendingClients.set(clientId, client);
    socket.setTimeout(10_000, () => {
      if (this.pendingClients.get(client.id) === client) socket.destroy();
    });
    this.acknowledge(socket);
    client.channel = new JsonFrameChannel(
      socket,
      (value) => this.handleClientFrame(client, value),
      () => socket.destroy(),
      rest,
    );
    socket.once("close", () => this.clientClosed(client, socket));
  }

  private async acceptClientTerminal(
    socket: Socket,
    auth: RuntimeAuthFrame,
    rest: Buffer,
    dimensions: TerminalDimensions | undefined,
  ): Promise<void> {
    const client = auth.clientId ? this.pendingClients.get(auth.clientId) ?? this.clients.get(auth.clientId) : undefined;
    if (!client || client.control.destroyed) {
      socket.destroy();
      return;
    }
    const previousDimensions = client.dimensions;
    client.dimensions = dimensions ?? client.dimensions ?? { columns: this.payload.columns, rows: this.payload.rows };
    if (!this.payload.independentViews && !(await this.resize(this.sharedDimensions(client)))) {
      client.dimensions = previousDimensions;
      socket.destroy();
      return;
    }
    if (client.control.destroyed || (this.clients.get(client.id) !== client && this.pendingClients.get(client.id) !== client)) {
      socket.destroy();
      return;
    }
    this.pendingClients.delete(client.id);
    client.control.setTimeout(0);
    this.clients.set(client.id, client);
    if (client.terminal) {
      client.output?.dispose();
      this.releaseOutputBackpressure(client.terminal);
      client.terminal.destroy();
    }
    const output = this.payload.independentViews ? undefined : new TerminalAttachOutput(
      this.replay.snapshot(),
      (bytes) => this.writeToTerminal(socket, bytes),
    );
    client.terminal = socket;
    client.output = output;
    client.terminalOptions = auth.terminal ?? runtimeTerminalOptions("auto", {});
    this.setInputOwner(client);
    this.attached = true;
    this.everAttached = true;
    this.keptDetached = false;
    this.cancelIdleTimer();
    await this.writeMetadataNow();
    if (rest.length > 0) this.queueInput(rest, this.payload.independentViews ? client : undefined);
    socket.on("data", (bytes: Buffer) => {
      if ((this.payload.independentViews || this.client === client) && client.terminal === socket) {
        this.queueInput(bytes, this.payload.independentViews ? client : undefined);
      }
    });
    socket.once("close", () => this.clientClosed(client, socket));
    socket.resume();
    this.acknowledge(socket);
    if (this.payload.independentViews) {
      this.attachChildView(client);
      return;
    }
    this.writeToTerminal(socket, ATTACH_RESET);
    const modes = this.terminalModes.restoreSequence();
    if (modes.length > 0) this.writeToTerminal(socket, Buffer.from(modes, "utf8"));
    const repainted = await this.requestChildRepaint();
    output?.finish(repainted);
  }

  private acceptChild(
    socket: Socket,
    auth: RuntimeAuthFrame,
    rest: Buffer,
  ): void {
    this.failChildRepaints();
    this.childChannel?.dispose();
    this.childSocket?.destroy();
    this.childSocket = socket;
    this.childSupportsRepaint = auth.supportsRepaint === true;
    this.childIndependentViews = this.payload.independentViews === true && auth.independentViews === true;
    this.acknowledge(socket);
    this.childChannel = new JsonFrameChannel(
      socket,
      (value) => this.handleChildFrame(value),
      () => socket.destroy(),
      rest,
    );
    socket.once("close", () => {
      if (this.childSocket !== socket) return;
      this.failChildRepaints();
      this.childChannel?.dispose();
      this.childChannel = undefined;
      this.childSocket = undefined;
      this.childSupportsRepaint = false;
      this.childIndependentViews = false;
    });
    if (this.childIndependentViews) {
      for (const client of this.clients.values()) this.attachChildView(client);
    } else if (this.attached) void this.requestChildRepaint();
    this.resolveChildReady?.();
  }

  private attachChildView(client: ActiveClient): void {
    if (!this.childIndependentViews || !client.terminal || client.terminal.destroyed || !client.dimensions) return;
    this.childChannel?.send({
      type: "view-attach", clientId: client.id,
      ...client.dimensions,
      terminal: client.terminalOptions ?? runtimeTerminalOptions("auto", {}),
    });
  }

  private requestChildRepaint(): Promise<boolean> {
    const channel = this.childChannel;
    if (!this.childSupportsRepaint || !channel) return Promise.resolve(false);
    const requestId = randomUUID();
    return new Promise<boolean>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (accepted: boolean): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        this.repaintRequests.delete(requestId);
        resolve(accepted);
      };
      this.repaintRequests.set(requestId, finish);
      timer = setTimeout(() => finish(false), CHILD_REPAINT_TIMEOUT_MS);
      timer.unref?.();
      if (!channel.send({ type: "repaint", requestId })) finish(false);
    });
  }

  private failChildRepaints(): void {
    for (const finish of [...this.repaintRequests.values()]) finish(false);
  }

  private handleClientFrame(client: ActiveClient, value: unknown): void {
    if (this.clients.get(client.id) !== client) return;
    const frame = clientFrame(value);
    if (!frame) return;
    if (frame.type === "ping") {
      client.channel?.send({ type: "pong" });
      return;
    }
    if (frame.type === "detach") {
      this.disconnectClient("requested", client);
      return;
    }
    if (frame.type === "claim-input") {
      if (this.payload.independentViews) return;
      if (client.terminal && !client.terminal.destroyed) this.setInputOwner(client);
      return;
    }
    if (frame.type === "input") {
      if (!client.terminal || client.terminal.destroyed) return;
      const bytes = Buffer.from(frame.data, "base64");
      if (bytes.toString("base64") !== frame.data) return;
      this.setInputOwner(client);
      this.queueInput(bytes, client);
      return;
    }
    const dimensions = dimensionsOf(frame);
    if (dimensions) {
      client.dimensions = dimensions;
      if (this.payload.independentViews) {
        if (this.childIndependentViews) this.childChannel?.send({ type: "view-resize", clientId: client.id, ...dimensions });
      } else void this.resize(this.sharedDimensions());
    }
  }

  private handleChildFrame(value: unknown): void {
    const frame = childFrame(value);
    if (!frame) return;
    if (frame.type === "view-output") {
      if (!this.payload.independentViews) return;
      const client = this.clients.get(frame.clientId);
      if (!client?.terminal) return;
      const bytes = Buffer.from(frame.data, "base64");
      if (bytes.toString("base64") === frame.data) this.writeToTerminal(client.terminal, bytes);
      return;
    }
    if (frame.type === "view-closed") {
      const client = this.clients.get(frame.clientId);
      if (this.payload.independentViews && client) this.disconnectClient("connection-lost", client);
      return;
    }
    if (frame.type === "repaint-result") {
      this.repaintRequests.get(frame.requestId)?.(frame.accepted);
      return;
    }
    if (frame.type === "minimise") {
      const client = frame.clientId ? this.clients.get(frame.clientId) : this.client;
      if (client) this.disconnectClient("minimise", client);
      return;
    }
    if (frame.type === "exiting") {
      this.expectedExitCode = frame.exitCode;
      return;
    }
    if (frame.type === "switch") {
      const target = frame.sessionId.trim();
      if (!target || target.length > 256) return;
      const client = frame.clientId ? this.clients.get(frame.clientId) : this.client;
      if (!client) return;
      client.channel?.send({
        type: "switch",
        sessionId: target,
        ...(frame.fresh ? { fresh: true } : {}),
      });
      this.closeClientSockets(client);
      if (frame.closeCurrent) {
        setTimeout(() => {
          if (!this.attached) this.requestGracefulStop();
        }, 80).unref?.();
      }
      return;
    }
    this.statusWrites = this.statusWrites
      .then(() => this.applyStatus(frame))
      .catch(() => undefined);
  }

  private async applyStatus(
    frame: Extract<RuntimeChildFrame, { type: "status" }>,
  ): Promise<void> {
    let changed = false;
    const nextId = frame.sessionId.trim();
    if (nextId && nextId !== this.sessionId && nextId.length <= 256) {
      const previousId = this.sessionId;
      await this.rebind(nextId);
      changed ||= this.sessionId !== previousId;
    }
    const nextCwd = frame.cwd || this.cwd;
    const nextTitle = frame.title?.trim() || undefined;
    const nextActive = frame.active ?? frame.busy;
    const nextEmpty = frame.empty === true;
    const nextIdentity = frame.identity;
    changed ||=
      nextCwd !== this.cwd ||
      nextTitle !== this.title ||
      nextIdentity !== this.identity ||
      frame.busy !== this.busy ||
      nextActive !== this.active ||
      nextEmpty !== this.empty;
    if (!changed) return;
    this.cwd = nextCwd;
    this.title = nextTitle;
    this.identity = nextIdentity;
    this.busy = frame.busy;
    this.active = nextActive;
    this.empty = nextEmpty;
    this.queueMetadata();
    this.scheduleIdleTimer();
  }

  private async rebind(nextId: string): Promise<void> {
    let nextLease = await tryAcquireRuntimeLease(nextId);
    if (!nextLease && (await reapStaleRuntimeLock(nextId))) {
      nextLease = await tryAcquireRuntimeLease(nextId);
    }
    if (!nextLease) return;
    const previousId = this.sessionId;
    const previousLease = this.lease;
    this.sessionId = nextId;
    this.lease = nextLease;
    await this.writeMetadataNow();
    await deleteRuntimeMetadata(previousId);
    await previousLease?.release();
  }

  private publishOutput(bytes: Uint8Array): void {
    if (this.payload.independentViews) return;
    this.replay.append(bytes);
    this.terminalModes.observe(bytes);
    for (const client of this.clients.values()) client.output?.push(bytes);
  }

  private writeToTerminal(terminal: Socket, bytes: Uint8Array): void {
    if (!terminal.writable || terminal.destroyed) return;
    const writable = terminal.write(bytes);
    if (terminal.writableLength > MAX_CLIENT_OUTPUT_BYTES) {
      const client = [...this.clients.values()].find((candidate) => candidate.terminal === terminal);
      if (client) this.disconnectClient("connection-lost", client);
      return;
    }
    if (
      !writable ||
      terminal.writableLength >= CLIENT_BACKPRESSURE_BYTES
    ) {
      this.applyOutputBackpressure(terminal);
    }
  }

  private applyOutputBackpressure(terminal: Socket): void {
    if (this.outputDrains.has(terminal)) return;
    const drain = (): void => this.releaseOutputBackpressure(terminal);
    this.outputDrains.set(terminal, drain);
    terminal.once("drain", drain);
    this.updateOutputBackpressure();
  }

  private releaseOutputBackpressure(terminal?: Socket): void {
    if (terminal) {
      const drain = this.outputDrains.get(terminal);
      if (drain) terminal.off("drain", drain);
      this.outputDrains.delete(terminal);
    } else {
      for (const [socket, drain] of this.outputDrains) socket.off("drain", drain);
      this.outputDrains.clear();
    }
    this.updateOutputBackpressure();
  }

  private updateOutputBackpressure(): void {
    if (this.payload.independentViews) return;
    const terminals = [...this.clients.values()].flatMap((client) =>
      client.terminal && !client.terminal.destroyed ? [client.terminal] : []);
    if (terminals.length > 0 && terminals.every((terminal) => this.outputDrains.has(terminal))) {
      this.transport?.pauseOutput();
    } else {
      this.transport?.resumeOutput();
    }
  }

  private async flushTerminalOutput(): Promise<void> {
    for (const client of this.clients.values()) client.output?.finish(false);
    const deadline = Date.now() + FINAL_OUTPUT_DRAIN_MS;
    while (Date.now() < deadline) {
      const paused = this.outputDrains.keys().next().value;
      if (paused) {
        await new Promise<void>((resolve) => {
          let settled = false;
          const finish = (): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            paused.off("drain", finish);
            resolve();
          };
          const timeout = setTimeout(
            finish,
            Math.max(1, Math.min(100, deadline - Date.now())),
          );
          timeout.unref?.();
          paused.once("drain", finish);
        });
        continue;
      }
      const remaining = Math.max(1, deadline - Date.now());
      await Promise.race([
        this.transport?.waitForOutputDrain?.() ?? Promise.resolve(),
        new Promise<void>((resolve) => {
          const timeout = setTimeout(resolve, remaining);
          timeout.unref?.();
        }),
      ]);
      if (this.outputDrains.size === 0) break;
    }
    this.releaseOutputBackpressure();
    await Promise.all([...this.clients.values()].map(async (client) => {
      const terminal = client.terminal;
      if (!terminal || terminal.destroyed || terminal.writableEnded || !terminal.writable) return;
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = (): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          resolve();
        };
        const timeout = setTimeout(finish, 1_000);
        timeout.unref?.();
        terminal.once("close", finish);
        terminal.end(finish);
      });
    }));
  }

  private queueInput(bytes: Uint8Array, source?: ActiveClient): void {
    const copy = Buffer.from(bytes);
    if (source) {
      source.inputBytes = (source.inputBytes ?? 0) + copy.length;
      if (source.inputBytes >= 64 * 1024) source.control.pause();
    }
    this.inputWrites = this.inputWrites
      .then(async () => {
        if (!this.payload.independentViews) return this.transport?.write(copy);
        await this.childReady;
        if (!source || this.clients.get(source.id) !== source || !this.childIndependentViews) return { status: "not-delivered" };
        for (let offset = 0; offset < copy.length; offset += 32 * 1024) {
          if (!this.childChannel?.send({ type: "view-input", clientId: source.id, data: copy.subarray(offset, offset + 32 * 1024).toString("base64") })) return { status: "not-delivered" };
        }
        return { status: "delivered" };
      })
      .then((result) => {
        if (source && result?.status !== "delivered" && !this.closing) this.disconnectClient("connection-lost", source);
      })
      .catch(() => {
        if (source && !this.closing) this.disconnectClient("connection-lost", source);
      })
      .finally(() => {
        if (source) {
          source.inputBytes = Math.max(0, (source.inputBytes ?? 0) - copy.length);
          if (source.inputBytes < 32 * 1024 && !source.control.destroyed) source.control.resume();
        }
      });
  }

  private resize(dimensions: TerminalDimensions): Promise<boolean> {
    const resized = this.resizeWrites.then(async () => {
      if (this.currentDimensions?.columns === dimensions.columns && this.currentDimensions.rows === dimensions.rows) return true;
      const accepted = await resizeRuntimeTransport(this.transport, dimensions);
      if (accepted) this.currentDimensions = dimensions;
      return accepted;
    });
    this.resizeWrites = resized.catch(() => false);
    return resized;
  }

  private sharedDimensions(candidate?: ActiveClient): TerminalDimensions {
    let columns = candidate?.dimensions?.columns ?? Number.POSITIVE_INFINITY;
    let rows = candidate?.dimensions?.rows ?? Number.POSITIVE_INFINITY;
    for (const client of this.clients.values()) {
      if (!client.terminal || client.terminal.destroyed || !client.dimensions) continue;
      columns = Math.min(columns, client.dimensions.columns);
      rows = Math.min(rows, client.dimensions.rows);
    }
    return {
      columns: Number.isFinite(columns) ? columns : this.payload.columns,
      rows: Number.isFinite(rows) ? rows : this.payload.rows,
    };
  }

  private setInputOwner(client: ActiveClient | undefined): void {
    if (this.client === client) return;
    this.client = client;
    if (this.payload.independentViews) return;
    for (const candidate of this.clients.values()) {
      candidate.channel?.send({ type: "input-owner", active: candidate === client });
    }
  }

  private refreshAttachment(): void {
    const attached = [...this.clients.values()].filter((client) => client.terminal && !client.terminal.destroyed);
    this.attached = attached.length > 0;
    this.everAttached ||= this.attached;
    if (!this.client?.terminal || this.client.terminal.destroyed || !this.clients.has(this.client.id)) {
      this.setInputOwner(attached.at(-1));
    }
    this.updateOutputBackpressure();
    if (this.attached && !this.payload.independentViews) void this.resize(this.sharedDimensions());
    this.queueMetadata();
    this.scheduleIdleTimer();
  }

  private clientClosed(client: ActiveClient, socket: Socket): void {
    if (socket === client.control && this.pendingClients.get(client.id) === client) {
      this.pendingClients.delete(client.id);
      client.channel?.dispose();
      return;
    }
    if (this.clients.get(client.id) !== client) return;
    if (client.control === socket) {
      this.closeClientSockets(client);
      return;
    }
    if (client.terminal === socket) {
      if (this.payload.independentViews) {
        this.closeClientSockets(client);
        return;
      }
      client.output?.dispose();
      client.output = undefined;
      client.terminal = undefined;
      this.releaseOutputBackpressure(socket);
      this.refreshAttachment();
    }
  }

  private broadcastFrame(frame: RuntimeHostFrame): void {
    for (const client of this.clients.values()) client.channel?.send(frame);
  }

  private sendToClient(frame: RuntimeHostFrame): void {
    this.client?.channel?.send(frame);
  }

  private disconnectClient(
    reason: Extract<RuntimeHostFrame, { type: "detached" }>["reason"],
    client = this.client,
  ): void {
    if (reason === "minimise" || reason === "requested") this.keptDetached = true;
    client?.channel?.send({
      type: "detached",
      reason,
      sessionId: this.sessionId,
    });
    this.closeClientSockets(client);
  }

  private closeClientSockets(client = this.client): void {
    if (!client) return;
    this.clients.delete(client.id);
    if (this.payload.independentViews) this.childChannel?.send({ type: "view-detach", clientId: client.id });
    client.output?.dispose();
    this.releaseOutputBackpressure(client.terminal);
    client.channel?.dispose();
    client.control.end();
    setTimeout(() => client.terminal?.end(), 50).unref?.();
    setTimeout(() => {
      client.terminal?.destroy();
      client.control.destroy();
    }, 250).unref?.();
    this.refreshAttachment();
  }

  private scheduleIdleTimer(): void {
    this.cancelIdleTimer();
    if (this.closing || this.attached || this.active) return;
    if (this.empty && this.everAttached && !this.keptDetached) {
      this.requestGracefulStop();
      return;
    }
    this.idleTimer = setTimeout(
      () => this.requestGracefulStop(),
      this.payload.idleTimeoutMs,
    );
    this.idleTimer.unref?.();
    void this.enforceIdleCap();
  }

  private async enforceIdleCap(): Promise<void> {
    await this.writeMetadataNow().catch(() => undefined);
    await enforceIdleRuntimeCap(this.sessionId).catch(() => undefined);
  }

  private cancelIdleTimer(): void {
    if (!this.idleTimer) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  private requestGracefulStop(): void {
    if (this.closing) return;
    this.closing = true;
    this.phase = "stopping";
    this.cancelIdleTimer();
    this.queueMetadata();
    if (!this.childChannel?.send({ type: "shutdown" })) {
      void this.transport?.requestTreeTermination("graceful");
    }
    this.forceTimer = setTimeout(() => {
      void this.transport?.requestTreeTermination("forceful");
    }, FORCE_STOP_MS);
    this.forceTimer.unref?.();
  }

  private metadataSnapshot(): RuntimeMetadata {
    const now = new Date().toISOString();
    const childPid = this.transport?.pid;
    const childIdentity = this.transport?.identity;
    return {
      version: RUNTIME_PROTOCOL_VERSION,
      sessionId: this.sessionId,
      hostPid: process.pid,
      ...(this.hostIdentity ? { hostIdentity: this.hostIdentity } : {}),
      ...(childPid ? { childPid } : {}),
      ...(childIdentity ? { childIdentity } : {}),
      socketPath: this.socketPath,
      token: this.token,
      cwd: this.cwd,
      ...(this.title ? { title: this.title } : {}),
      ...(this.identity ? { identity: this.identity } : {}),
      startedAt: this.startedAt,
      updatedAt: now,
      phase: this.phase,
      busy: this.busy,
      active: this.active,
      attached: this.attached,
      ...(this.empty ? { empty: true } : {}),
      ...(this.payload.independentViews ? { independentViews: true } : {}),
      ...(this.error ? { error: this.error } : {}),
    };
  }

  private queueMetadata(): void {
    if (this.cleaning || this.phase === "failed") return;
    this.metadataDirty = true;
    if (this.metadataTimer) return;
    this.metadataTimer = setTimeout(() => {
      this.metadataTimer = undefined;
      this.flushQueuedMetadata();
    }, METADATA_DEBOUNCE_MS);
    this.metadataTimer.unref?.();
  }

  private flushQueuedMetadata(): void {
    if (!this.metadataDirty || this.phase === "failed") return;
    this.metadataDirty = false;
    const snapshot = this.metadataSnapshot();
    this.metadataWrites = this.metadataWrites
      .then(() => writeRuntimeMetadata(snapshot))
      .catch(() => undefined);
  }

  private async writeMetadataNow(): Promise<void> {
    if (this.metadataTimer) {
      clearTimeout(this.metadataTimer);
      this.metadataTimer = undefined;
    }
    this.metadataDirty = false;
    const snapshot = this.metadataSnapshot();
    const write = this.metadataWrites
      .catch(() => undefined)
      .then(() => writeRuntimeMetadata(snapshot));
    this.metadataWrites = write.catch(() => undefined);
    await write;
  }

  private installSignals(): void {
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      const handler = (): void => this.requestGracefulStop();
      this.signalHandlers.set(signal, handler);
      process.on(signal, handler);
    }
    if (process.platform !== "win32") {
      const handler = (): void => undefined;
      this.signalHandlers.set("SIGHUP", handler);
      process.on("SIGHUP", handler);
    }
  }

  private removeSignals(): void {
    for (const [signal, handler] of this.signalHandlers) {
      process.off(signal, handler);
    }
    this.signalHandlers.clear();
  }

  private async cleanup(): Promise<void> {
    if (this.cleaning) return;
    this.cleaning = true;
    this.closing = true;
    this.resolveChildReady?.();
    this.cancelIdleTimer();
    if (this.metadataTimer) clearTimeout(this.metadataTimer);
    this.metadataTimer = undefined;
    this.metadataDirty = false;
    if (this.forceTimer) clearTimeout(this.forceTimer);
    if (this.livenessTimer) clearTimeout(this.livenessTimer);
    this.releaseOutputBackpressure();
    this.removeSignals();
    for (const client of this.clients.values()) this.closeClientSockets(client);
    this.failChildRepaints();
    this.childChannel?.dispose();
    this.childSocket?.destroy();
    for (const socket of this.connections) socket.destroy();
    this.connections.clear();
    this.pendingClients.clear();
    await closeServer(this.server);
    if (!this.exitOutcome && this.transport) {
      await this.transport.requestTreeTermination("forceful").catch(() => undefined);
    }
    await this.transport?.dispose().catch(() => undefined);
    await this.metadataWrites.catch(() => undefined);
    await deleteRuntimeMetadata(this.sessionId);
    await this.lease?.release();
    if (process.platform !== "win32" && isRuntimeSocketPath(this.socketPath)) {
      await rm(this.socketPath, { force: true }).catch(() => undefined);
    }
  }
}

export async function runRuntimeHostFromEnvironment(): Promise<boolean> {
  const encoded = process.env[RUNTIME_HOST_ENV];
  if (!encoded) return false;
  delete process.env[RUNTIME_HOST_ENV];
  try {
    const payload = decodeRuntimeHostPayload(encoded);
    if (!payload) throw new Error("invalid session runtime host payload");
    await new SessionRuntimeHost(payload).run();
    return true;
  } catch (error) {
    reportRuntimeStartupError(error);
    throw error;
  }
}

export function runtimeHostClientId(): string {
  return `${process.pid}-${randomUUID()}`;
}
