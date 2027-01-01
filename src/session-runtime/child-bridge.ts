import type { Socket } from "node:net";
import {
  RUNTIME_CHILD_ENV,
  RUNTIME_SOCKET_ENV,
  RUNTIME_TOKEN_ENV,
  runtimeChildValue,
} from "./launch.js";
import {
  JsonFrameChannel,
  connectRuntimeSocket,
  readFirstFrame,
  sendFrame,
} from "./protocol.js";
import {
  RUNTIME_PROTOCOL_VERSION,
  type RuntimeAckFrame,
  type RuntimeChildFrame,
  type RuntimeHostFrame,
  type RuntimeViewFrame,
} from "./types.js";
import { runtimeViewFrame } from "./terminal-options.js";
import type { Identity } from "../identity.js";

const SOCKET_FLUSH_TIMEOUT_MS = 1_000;

function closeAfterFlush(socket: Socket): Promise<void> {
  if (socket.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve();
    };
    const timer = setTimeout(finish, SOCKET_FLUSH_TIMEOUT_MS);
    timer.unref?.();
    socket.on("error", finish);
    socket.end(finish);
  });
}

function isAck(value: unknown): value is RuntimeAckFrame {
  if (!value || typeof value !== "object") return false;
  const frame = value as Partial<RuntimeAckFrame>;
  return (
    frame.version === RUNTIME_PROTOCOL_VERSION &&
    frame.type === "ack" &&
    typeof frame.sessionId === "string"
  );
}

function hostFrame(value: unknown): RuntimeHostFrame | undefined {
  const view = runtimeViewFrame(value);
  if (view) return view;
  if (!value || typeof value !== "object") return undefined;
  const frame = value as Partial<RuntimeHostFrame>;
  if (frame.type === "shutdown" || frame.type === "pong") {
    return frame as RuntimeHostFrame;
  }
  if (
    frame.type === "repaint" &&
    typeof frame.requestId === "string" &&
    frame.requestId.length > 0 &&
    frame.requestId.length <= 128
  ) {
    return frame as RuntimeHostFrame;
  }
  return undefined;
}

export interface RuntimeChildStatus {
  readonly sessionId: string;
  readonly cwd: string;
  readonly busy: boolean;
  readonly active: boolean;
  readonly empty?: boolean | undefined;
  readonly title?: string | undefined;
  readonly identity?: Identity | undefined;
}

export class RuntimeChildBridge {
  private socket: Socket | undefined;
  private channel: JsonFrameChannel | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private latestStatus: RuntimeChildStatus | undefined;
  private lastSentStatusKey: string | undefined;
  private shutdown: (() => void) | undefined;
  private repaint: (() => boolean) | undefined;
  private readonly pendingRepaints = new Set<string>();
  private disposed = false;
  private connecting: Promise<boolean> | undefined;
  private viewHandler: ((frame: RuntimeViewFrame) => void) | undefined;

  constructor(
    private readonly socketPath: string,
    private readonly token: string,
    private readonly supportsRepaint = false,
    private readonly independentViews = false,
  ) {}

  async connect(): Promise<boolean> {
    if (this.disposed) return false;
    if (this.channel && this.socket && !this.socket.destroyed) return true;
    this.connecting ??= this.open().finally(() => {
      this.connecting = undefined;
    });
    return await this.connecting;
  }

  setShutdownHandler(handler: () => void): void {
    this.shutdown = handler;
  }

  setViewHandler(handler: ((frame: RuntimeViewFrame) => void) | undefined): void {
    this.viewHandler = handler;
  }

  writeView(clientId: string, bytes: Uint8Array): boolean {
    for (let offset = 0; offset < bytes.length; offset += 32 * 1024) {
      if (!this.send({ type: "view-output", clientId, data: Buffer.from(bytes.subarray(offset, offset + 32 * 1024)).toString("base64") })) return false;
    }
    return true;
  }

  closeView(clientId: string): boolean {
    return this.send({ type: "view-closed", clientId });
  }

  setRepaintHandler(handler: (() => boolean) | undefined): void {
    this.repaint = handler;
    if (!handler || this.disposed || this.pendingRepaints.size === 0) return;
    const pending = [...this.pendingRepaints];
    this.pendingRepaints.clear();
    for (const requestId of pending) this.answerRepaint(requestId);
  }

  report(status: RuntimeChildStatus): void {
    const title = status.title?.trim().slice(0, 256) || undefined;
    const normalized: RuntimeChildStatus = {
      sessionId: status.sessionId.trim().slice(0, 256),
      cwd: status.cwd.slice(0, 4096),
      busy: status.busy,
      active: status.active,
      ...(status.empty ? { empty: true } : {}),
      ...(title ? { title } : {}),
      ...(status.identity ? { identity: status.identity } : {}),
    };
    const key = JSON.stringify([
      normalized.sessionId,
      normalized.cwd,
      normalized.busy,
      normalized.active,
      normalized.empty === true,
      normalized.title ?? null,
      normalized.identity ?? null,
    ]);
    this.latestStatus = normalized;
    if (
      key === this.lastSentStatusKey &&
      this.channel &&
      this.socket &&
      !this.socket.destroyed
    ) {
      return;
    }
    if (
      this.send({
        type: "status",
        sessionId: normalized.sessionId,
        cwd: normalized.cwd,
        busy: normalized.busy,
        active: normalized.active,
        ...(normalized.empty ? { empty: true } : {}),
        ...(normalized.title ? { title: normalized.title } : {}),
        ...(normalized.identity ? { identity: normalized.identity } : {}),
      })
    ) {
      this.lastSentStatusKey = key;
      return;
    }
    this.scheduleReconnect();
  }

  minimise(clientId?: string): boolean {
    return this.send({ type: "minimise", ...(clientId ? { clientId } : {}) });
  }

  switchSession(sessionId: string, closeCurrent: boolean, fresh = false, clientId?: string): boolean {
    return this.send({
      type: "switch",
      sessionId,
      closeCurrent,
      ...(fresh ? { fresh: true } : {}),
      ...(clientId ? { clientId } : {}),
    });
  }

  dispose(exitCode = 0): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.send({ type: "exiting", exitCode });
    this.disposed = true;
    this.repaint = undefined;
    this.viewHandler = undefined;
    this.pendingRepaints.clear();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.channel?.dispose();
    const socket = this.socket;
    this.channel = undefined;
    this.socket = undefined;
    this.lastSentStatusKey = undefined;
    return socket ? closeAfterFlush(socket) : Promise.resolve();
  }

  private async open(): Promise<boolean> {
    let socket: Socket | undefined;
    try {
      socket = await connectRuntimeSocket(this.socketPath);
      sendFrame(socket, {
        version: RUNTIME_PROTOCOL_VERSION,
        type: "auth",
        role: "child",
        token: this.token,
        ...(this.supportsRepaint ? { supportsRepaint: true } : {}),
        ...(this.independentViews ? { independentViews: true } : {}),
      });
      const first = await readFirstFrame(socket);
      if (!isAck(first.value)) throw new Error("runtime host rejected child channel");
      if (this.disposed) {
        socket.destroy();
        return false;
      }
      const connected = socket;
      this.socket = connected;
      this.channel = new JsonFrameChannel(
        connected,
        (value) => this.receive(value),
        () => connected.destroy(),
        first.rest,
      );
      connected.once("close", () => this.closed(connected));
      this.lastSentStatusKey = undefined;
      if (this.latestStatus) this.report(this.latestStatus);
      return true;
    } catch {
      socket?.destroy();
      this.scheduleReconnect();
      return false;
    }
  }

  private receive(value: unknown): void {
    const frame = hostFrame(value);
    const view = runtimeViewFrame(frame);
    if (view && !this.disposed) {
      this.viewHandler?.(view);
      return;
    }
    if (frame?.type === "shutdown") {
      this.shutdown?.();
      return;
    }
    if (frame?.type !== "repaint" || this.disposed) return;
    if (!this.repaint) {
      if (this.pendingRepaints.size >= 8) {
        const oldest = this.pendingRepaints.values().next().value;
        if (oldest) this.pendingRepaints.delete(oldest);
      }
      this.pendingRepaints.add(frame.requestId);
      return;
    }
    this.answerRepaint(frame.requestId);
  }

  private answerRepaint(requestId: string): void {
    let accepted = false;
    try {
      accepted = this.repaint?.() === true;
    } catch {
      accepted = false;
    }
    this.send({
      type: "repaint-result",
      requestId,
      accepted,
    });
  }

  private send(frame: RuntimeChildFrame): boolean {
    return this.channel?.send(frame) ?? false;
  }

  private closed(socket: Socket): void {
    if (this.socket !== socket) return;
    this.channel?.dispose();
    this.channel = undefined;
    this.socket = undefined;
    this.lastSentStatusKey = undefined;
    this.pendingRepaints.clear();
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.connect();
    }, 500);
    this.reconnectTimer.unref?.();
  }
}

export function createRuntimeChildBridge(
  supportsRepaint = false,
  independentViews = false,
): RuntimeChildBridge | undefined {
  if (runtimeChildValue(RUNTIME_CHILD_ENV) !== "1") return undefined;
  const socketPath = runtimeChildValue(RUNTIME_SOCKET_ENV)?.trim();
  const token = runtimeChildValue(RUNTIME_TOKEN_ENV)?.trim();
  if (!socketPath || !token || !/^[a-f0-9]{64}$/i.test(token)) return undefined;
  return new RuntimeChildBridge(socketPath, token, supportsRepaint, independentViews);
}
