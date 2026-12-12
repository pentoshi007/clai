import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TERMINAL_MODE_RESET } from "../../src/os/screen-sequences.js";
import {
  RUNTIME_CHILD_ENV,
  RUNTIME_DISABLE_ENV,
  RUNTIME_HOST_ENV,
} from "../../src/session-runtime/launch.js";
import type { RuntimeMetadata } from "../../src/session-runtime/types.js";

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  readFirstFrame: vi.fn(),
  findLiveRuntime: vi.fn(),
  probeRuntime: vi.fn(),
  probePtyCapability: vi.fn(),
  latestLiveRuntime: vi.fn(),
  listSessionSummaries: vi.fn(),
}));

vi.mock("../../src/session-runtime/protocol.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/session-runtime/protocol.js")>()),
  connectRuntimeSocket: mocks.connect,
  readFirstFrame: mocks.readFirstFrame,
}));

vi.mock("../../src/session-runtime/discovery.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/session-runtime/discovery.js")>()),
  findLiveRuntime: mocks.findLiveRuntime,
  probeRuntime: mocks.probeRuntime,
  latestLiveRuntime: mocks.latestLiveRuntime,
}));

vi.mock("../../src/store/history.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/store/history.js")>()),
  listSessionSummaries: mocks.listSessionSummaries,
}));

vi.mock("../../src/interactive-session/transport-node-pty.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/interactive-session/transport-node-pty.js")>()),
  probePtyCapability: mocks.probePtyCapability,
}));

vi.mock("../../src/store/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/store/config.js")>()),
  getConfig: () => ({ privateMode: false }),
}));

import { tryRunDurableInteractive } from "../../src/session-runtime/client.js";

class Input extends PassThrough {
  readonly isTTY = true;
  isRaw = false;
  readonly rawChanges: boolean[] = [];

  setRawMode(raw: boolean): this {
    this.isRaw = raw;
    this.rawChanges.push(raw);
    return this;
  }
}

class Socket extends EventEmitter {
  writable = true;
  destroyed = false;
  readableEnded = false;
  paused = true;
  backpressured = false;
  rest = Buffer.alloc(0);
  readonly writes: Array<string | Buffer> = [];

  get writableNeedDrain(): boolean {
    return this.backpressured;
  }

  write(bytes: string | Buffer): boolean {
    this.writes.push(bytes);
    return !this.backpressured;
  }

  pause(): this {
    this.paused = true;
    return this;
  }

  resume(): this {
    this.paused = false;
    return this;
  }

  destroy(): this {
    if (this.destroyed) return this;
    this.destroyed = true;
    this.writable = false;
    this.emit("close");
    return this;
  }

  frame(value: unknown): void {
    this.emit("data", Buffer.from(`${JSON.stringify(value)}\n`));
  }
}

class Output extends EventEmitter {
  readonly isTTY = true;
  readonly columns = 100;
  readonly rows = 30;
  readonly writableNeedDrain = false;
  holdResets = false;
  throwOnReplay = false;
  readonly writes: string[] = [];
  readonly pendingResets: Array<(error?: Error | null) => void> = [];

  write(bytes: string | Buffer, callback?: (error?: Error | null) => void): boolean {
    if (this.throwOnReplay && Buffer.isBuffer(bytes)) throw new Error("replay failed");
    const text = bytes.toString();
    this.writes.push(text);
    if (callback) {
      if (this.holdResets && text.startsWith(TERMINAL_MODE_RESET)) {
        this.pendingResets.push(callback);
      } else {
        callback();
      }
    }
    return true;
  }
}

function metadata(sessionId: string): RuntimeMetadata {
  return {
    version: 1,
    sessionId,
    hostPid: 1234,
    socketPath: `/tmp/${sessionId}.sock`,
    token: "a".repeat(64),
    cwd: "/tmp",
    startedAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    phase: "running",
    busy: false,
    attached: false,
  };
}

describe("durable client terminal handoff", () => {
  let input: Input;
  let output: Output;
  let control: Socket;
  let terminal: Socket;
  let previousExitCode: typeof process.exitCode;

  beforeEach(() => {
    vi.resetAllMocks();
    for (const key of [RUNTIME_CHILD_ENV, RUNTIME_DISABLE_ENV, RUNTIME_HOST_ENV]) {
      vi.stubEnv(key, undefined);
    }
    input = new Input();
    output = new Output();
    control = new Socket();
    terminal = new Socket();
    previousExitCode = process.exitCode;
    vi.spyOn(process, "stdin", "get").mockReturnValue(input as unknown as NodeJS.ReadStream);
    vi.spyOn(process, "stdout", "get").mockReturnValue(output as unknown as NodeJS.WriteStream);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    mocks.probePtyCapability.mockResolvedValue({ available: false, platform: process.platform, reason: "not installed" });
    mocks.findLiveRuntime.mockImplementation(async (id: string) => metadata(id));
    mocks.probeRuntime.mockResolvedValue(false);
    mocks.connect.mockResolvedValueOnce(control).mockResolvedValueOnce(terminal);
    mocks.readFirstFrame.mockImplementation(async (socket: Socket) => ({
      value: { version: 1, type: "ack", sessionId: "first" },
      rest: socket.rest,
    }));
  });

  afterEach(() => {
    input.destroy();
    process.exitCode = previousExitCode;
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  function run(): Promise<boolean> {
    return tryRunDurableInteractive({
      entryPath: "/tmp/clai-entry.js",
      childArgs: [],
      resume: { kind: "id", id: "first" },
    });
  }

  async function attached(socket = terminal): Promise<void> {
    await vi.waitFor(() => expect(socket.listenerCount("data")).toBe(1));
  }

  function detach(socket = control): void {
    socket.frame({ type: "detached", sessionId: "first", reason: "requested" });
  }

  it("restores the original terminal background on detach before releasing raw input", async () => {
    for (const key of ["NO_COLOR", "TMUX", "STY", "FORCE_COLOR"]) vi.stubEnv(key, undefined);
    vi.stubEnv("CLAI_THEME", "dark");
    vi.stubEnv("TERM", "xterm-256color");
    vi.stubEnv("COLORTERM", "truecolor");
    const running = run();
    expect(output.writes).toContain("\x1b]11;?\x07");
    input.write("\x1b]11;rgb:0202/0d0d/1717\x07");
    await attached();
    expect(output.writes).toContain("\x1b]11;#000000\x07");
    output.holdResets = true;
    detach();
    await vi.waitFor(() => expect(output.pendingResets).toHaveLength(1));
    expect(output.writes.at(-2)).toBe("\x1b]11;rgb:0202/0d0d/1717\x07");
    expect(input.isRaw).toBe(true);
    output.pendingResets.shift()!();
    expect(await running).toBe(true);
    expect(input.isRaw).toBe(false);
    expect(input.listenerCount("data")).toBe(0);
  });

  it("uses the live window size on attach and forwards one update per distinct resize", async () => {
    let rows = 31;
    Object.assign(output, { getWindowSize: () => [116, rows] });
    const running = run();
    await attached();
    expect(JSON.parse(String(terminal.writes[0]))).toMatchObject({ columns: 116, rows: 31 });
    rows = 32;
    output.emit("resize");
    output.emit("resize");
    rows = 29;
    output.emit("resize");
    const sizes = control.writes.map(bytes => JSON.parse(String(bytes))).filter(frame => frame.type === "resize");
    expect(sizes.map(frame => [frame.columns, frame.rows])).toEqual([[116, 31], [116, 32], [116, 29]]);
    detach();
    expect(await running).toBe(true);
    expect(output.listenerCount("resize")).toBe(0);
  });

  it("attaches and minimises even when native PTY probing would throw", async () => {
    mocks.probePtyCapability.mockRejectedValueOnce(new Error("native addon unavailable"));
    const running = run();
    await attached();
    control.frame({ type: "detached", sessionId: "first", reason: "minimise" });
    expect(await running).toBe(true);
    expect(mocks.probePtyCapability).not.toHaveBeenCalled();
    expect(output.writes.join("")).toContain("running in the background");
  });

  it.each(["detach", "exit"])("flushes terminal reset before restoring raw mode on %s", async (outcome) => {
    output.holdResets = true;
    const running = run();
    await attached();
    terminal.emit("data", Buffer.from("\u001b[?1049h\u001b[?1000h"));
    if (outcome === "exit") {
      terminal.readableEnded = true;
      control.frame({ type: "exit", exitCode: 0 });
    } else {
      detach();
    }
    await vi.waitFor(() => expect(output.pendingResets).toHaveLength(1));
    expect(input.rawChanges).toEqual([true]);
    expect(input.isPaused()).toBe(false);
    expect(output.writes.at(-1)).toBe(`${TERMINAL_MODE_RESET}\u001b[?1049l`);
    input.write("\u001b[<64;12;9M");
    expect(input.readableLength).toBe(0);
    expect(terminal.writes.filter(Buffer.isBuffer)).toHaveLength(0);
    output.pendingResets.shift()!();
    expect(await running).toBe(true);
    expect(input.rawChanges).toEqual([true, false]);
    expect(input.isPaused()).toBe(true);
    expect(input.listenerCount("data")).toBe(0);
    expect(output.listenerCount("error")).toBe(0);
  });

  it("keeps raw mode and discards input throughout switch lookup and handshake", async () => {
    const nextControl = new Socket();
    const nextTerminal = new Socket();
    let resolveLookup!: (value: RuntimeMetadata) => void;
    let resolveConnection!: (value: Socket) => void;
    const lookup = new Promise<RuntimeMetadata>((resolve) => { resolveLookup = resolve; });
    const connection = new Promise<Socket>((resolve) => { resolveConnection = resolve; });
    mocks.connect.mockImplementationOnce(() => connection).mockResolvedValueOnce(nextTerminal);
    const running = run();
    await attached();
    terminal.backpressured = true;
    input.write("before");
    expect(input.isPaused()).toBe(true);
    mocks.findLiveRuntime.mockImplementationOnce(() => lookup);
    control.frame({ type: "switch", sessionId: "second", fresh: false });
    await vi.waitFor(() => expect(mocks.findLiveRuntime).toHaveBeenCalledWith("second"));
    expect(input.isPaused()).toBe(false);
    input.write("\u001b[<64;12;9M");
    expect(input.readableLength).toBe(0);
    expect(input.rawChanges).toEqual([true]);
    resolveLookup(metadata("second"));
    await vi.waitFor(() => expect(mocks.connect).toHaveBeenCalledTimes(3));
    input.write("\u001b[<65;12;9M");
    expect(input.readableLength).toBe(0);
    expect(input.rawChanges).toEqual([true]);
    resolveConnection(nextControl);
    await attached(nextTerminal);
    expect(nextTerminal.writes.filter(Buffer.isBuffer)).toHaveLength(0);
    input.write("after");
    expect(nextTerminal.writes.filter(Buffer.isBuffer).map(String)).toEqual(["after"]);
    detach(nextControl);
    expect(await running).toBe(true);
    expect(input.rawChanges).toEqual([true, false]);
  });

  it("restores an already raw terminal without turning echo on", async () => {
    input.isRaw = true;
    const running = run();
    await attached();
    detach();
    expect(await running).toBe(true);
    expect(input.rawChanges).toEqual([true, true]);
  });

  it("restores the terminal when termination arrives during a connection transition", async () => {
    let resolveConnection!: (socket: Socket) => void;
    const connection = new Promise<Socket>((resolve) => { resolveConnection = resolve; });
    mocks.connect.mockReset().mockImplementationOnce(() => connection).mockResolvedValueOnce(terminal);
    const running = run();
    await vi.waitFor(() => expect(mocks.connect).toHaveBeenCalledTimes(1));
    process.emit("SIGTERM");
    expect(input.rawChanges).toEqual([true]);
    input.write("\u001b[<64;12;9M");
    expect(input.readableLength).toBe(0);
    resolveConnection(control);
    expect(await running).toBe(true);
    expect(process.exitCode).toBe(143);
    expect(input.rawChanges).toEqual([true, false]);
    expect(input.listenerCount("data")).toBe(0);
    expect(terminal.destroyed).toBe(true);
  });

  it("cleans up sockets and raw mode when initial replay throws", async () => {
    terminal.rest = Buffer.from("\u001b[?1049h");
    output.throwOnReplay = true;
    expect(await run()).toBe(false);
    expect(control.destroyed).toBe(true);
    expect(terminal.destroyed).toBe(true);
    expect(input.rawChanges).toEqual([true, false]);
    expect(input.listenerCount("data")).toBe(0);
    expect(terminal.listenerCount("data")).toBe(0);
    expect(output.writes).toContain(`${TERMINAL_MODE_RESET}\u001b[?1049l`);
  });

  it("keeps a failed live attachment from starting a second foreground session", async () => {
    terminal.rest = Buffer.from("\u001b[?1049h");
    output.throwOnReplay = true;
    mocks.probeRuntime.mockResolvedValue(true);
    expect(await run()).toBe(true);
    expect(process.exitCode).toBe(1);
    expect(process.stderr.write).toHaveBeenCalledWith(expect.stringContaining("clai --resume first"));
    expect(vi.mocked(process.stderr.write).mock.calls.some(([text]) => String(text).includes("using foreground mode"))).toBe(false);
    expect(control.destroyed).toBe(true);
    expect(terminal.destroyed).toBe(true);
    expect(input.rawChanges).toEqual([true, false]);
  });

  it("keeps pending input bounded until ownership is granted, even if the terminal drains", async () => {
    const running = run();
    await attached();
    control.frame({ type: "input-owner", active: false });
    input.write("\x1d");
    const pending = Buffer.alloc(64 * 1024, "x");
    input.write(pending);
    expect(input.isPaused()).toBe(true);
    expect(terminal.writes.filter(Buffer.isBuffer)).toHaveLength(0);
    terminal.emit("drain");
    expect(input.isPaused()).toBe(true);
    terminal.backpressured = true;
    control.frame({ type: "input-owner", active: true });
    expect(terminal.writes.filter(Buffer.isBuffer)).toEqual([pending]);
    expect(input.isPaused()).toBe(true);
    terminal.backpressured = false;
    terminal.emit("drain");
    expect(input.isPaused()).toBe(false);
    detach();
    expect(await running).toBe(true);
  });

  it("lets a passive viewer claim input with a fragmented terminal shortcut", async () => {
    const running = run();
    await attached();
    control.frame({ type: "input-owner", active: false });
    input.write("\x1b[93;");
    input.write("5u");
    input.write("follow-up\r");
    expect(control.writes.map(String)).toContain('{"type":"claim-input"}\n');
    expect(terminal.writes.filter(Buffer.isBuffer)).toHaveLength(0);
    control.frame({ type: "input-owner", active: true });
    expect(terminal.writes.filter(Buffer.isBuffer).map(String)).toEqual(["follow-up\r"]);
    detach();
    expect(await running).toBe(true);
  });

  it("automatically claims an older host when an attachment starts typing", async () => {
    const running = run();
    await attached();
    control.frame({ type: "input-owner", active: false });
    input.write("follow-up\r");
    expect(control.writes.map(String)).toContain('{"type":"claim-input"}\n');
    expect(terminal.writes.filter(Buffer.isBuffer)).toHaveLength(0);
    control.frame({ type: "input-owner", active: true });
    expect(terminal.writes.filter(Buffer.isBuffer).map(String)).toEqual(["follow-up\r"]);
    detach();
    expect(await running).toBe(true);
  });

  function enableSharedInput(): void {
    mocks.readFirstFrame.mockImplementation(async (socket: Socket) => ({
      value: { version: 1, type: "ack", sessionId: "first", sharedInput: true },
      rest: socket.rest,
    }));
  }

  function submittedInput(): Buffer {
    return Buffer.concat(control.writes.map(String).map((text) => JSON.parse(text) as { type: string; data?: string })
      .filter((frame) => frame.type === "input").map((frame) => Buffer.from(frame.data!, "base64")));
  }

  it("submits from any attachment while ownership changes, including Ctrl+C", async () => {
    enableSharedInput();
    const running = run();
    await attached();
    control.frame({ type: "input-owner", active: false });
    input.write("first");
    control.frame({ type: "input-owner", active: true });
    input.write(" second");
    control.frame({ type: "input-owner", active: false });
    input.write("\r\x03");
    expect(submittedInput().toString()).toBe("first second\r\x03");
    expect(terminal.writes.filter(Buffer.isBuffer)).toHaveLength(0);
    expect(control.writes.map(String).some((text) => text.includes('"claim-input"') || text.includes('"detach"'))).toBe(false);
    detach();
    expect(await running).toBe(true);
  });

  it("bounds input frames and waits for control drain when submitting a large paste", async () => {
    enableSharedInput();
    const running = run();
    await attached();
    control.frame({ type: "input-owner", active: false });
    control.backpressured = true;
    const paste = `\x1b[200~${"界\x1b[12;40R".repeat(10_000)}\x1b[201~`;
    input.write(paste);
    expect(submittedInput().toString()).toBe(paste);
    expect(control.writes.every((text) => Buffer.byteLength(text) <= 64 * 1024)).toBe(true);
    expect(input.isPaused()).toBe(true);
    terminal.emit("drain");
    expect(input.isPaused()).toBe(true);
    control.backpressured = false;
    control.emit("drain");
    expect(input.isPaused()).toBe(false);
    detach();
    expect(await running).toBe(true);
  });

  it("ignores a viewer's terminal replies and forwards replies only from the active terminal", async () => {
    enableSharedInput();
    const running = run();
    await attached();
    control.frame({ type: "input-owner", active: false });
    input.write("\x1b[?1;");
    input.write("2c\x1b[12;40R");
    expect(submittedInput()).toHaveLength(0);
    expect(terminal.writes.filter(Buffer.isBuffer)).toHaveLength(0);
    control.frame({ type: "input-owner", active: true });
    input.write("\x1b[?1;2c");
    expect(terminal.writes.filter(Buffer.isBuffer).map(String)).toEqual(["\x1b[?1;2c"]);
    detach();
    expect(await running).toBe(true);
  });

  it.each(["live", "saved"])("selects the newest %s session globally for bare resume", async (newest) => {
    const live = { ...metadata("live"), cwd: "/another-project", updatedAt: newest === "live" ? "2026-02-02T00:00:00.000Z" : "2026-01-01T00:00:00.000Z" };
    mocks.latestLiveRuntime.mockResolvedValue(live);
    mocks.listSessionSummaries.mockResolvedValue([{ id: "saved", updatedAt: "2026-02-01T00:00:00.000Z" }]);
    const running = tryRunDurableInteractive({ entryPath: "/tmp/clai-entry.js", childArgs: [], resume: { kind: "latest", scope: "global" } });
    await attached();
    expect(mocks.latestLiveRuntime).toHaveBeenCalledWith();
    expect(mocks.listSessionSummaries).toHaveBeenCalledWith(1, { recovery: "blocking" });
    expect(mocks.findLiveRuntime).toHaveBeenCalledWith(newest);
    detach();
    expect(await running).toBe(true);
  });

  it("closes both channels and restores raw mode when terminal authentication fails", async () => {
    mocks.readFirstFrame
      .mockResolvedValueOnce({ value: { version: 1, type: "ack", sessionId: "first" }, rest: Buffer.alloc(0) })
      .mockRejectedValueOnce(new Error("handshake failed"));
    expect(await run()).toBe(false);
    expect(control.destroyed).toBe(true);
    expect(terminal.destroyed).toBe(true);
    expect(input.rawChanges).toEqual([true, false]);
    expect(input.listenerCount("data")).toBe(0);
  });

  it.each(["error", "timeout"])("releases raw mode when reset completion ends with %s", async (failure) => {
    output.holdResets = true;
    const running = run();
    await attached();
    vi.useFakeTimers();
    detach();
    await vi.waitFor(() => expect(output.pendingResets).toHaveLength(1));
    expect(input.rawChanges).toEqual([true]);
    if (failure === "error") output.emit("error", new Error("terminal closed"));
    else await vi.advanceTimersByTimeAsync(1_000);
    expect(await running).toBe(true);
    expect(input.rawChanges).toEqual([true, false]);
    expect(output.listenerCount("error")).toBe(0);
    output.pendingResets.shift()!();
    expect(input.rawChanges).toEqual([true, false]);
  });
});
