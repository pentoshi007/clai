import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { JsonFrameChannel, readFirstFrame, sendFrame } from "../src/session-runtime/protocol.js";
import { RUNTIME_PROTOCOL_VERSION } from "../src/session-runtime/types.js";

const executable = resolve(process.argv[2]!);
const sessionId = `classic-${randomUUID()}`;
const token = randomBytes(32).toString("hex");
const socketPath = `\\\\.\\pipe\\${sessionId}`;
const directory = await mkdtemp(join(tmpdir(), "clai classic "));
const env = {
  ...process.env,
  CLAI_CONFIG_DIR: join(directory, "config"), CLAI_DATA_DIR: join(directory, "data"),
  CLAI_ARTIFACT_DIR: join(directory, "artifacts"), CLAI_LOG_DIR: join(directory, "logs"),
  CLAI_NO_BROWSER: "1", CLAI_DISABLE_KEYCHAIN: "1", CLAI_OFFLINE: "1", CLAI_NO_UPDATE_CHECK: "1",
  CLAI_UI: "opentui",
};

function verifyHelp(): void {
  const options = { cwd: directory, env, timeout: 15_000, windowsHide: true };
  for (const args of [[], ["--classic"], ["--tui"], ["--ui", "opentui"]]) {
    const help = execFileSync(executable, [...args, "--help"], options).toString();
    assert.match(help, /--classic/);
    assert.doesNotMatch(help, /opentui|--tui|--ui /i);
  }
}

function viewText(frame: unknown): { id: string; text: string } | undefined {
  if (!frame || typeof frame !== "object" || !("type" in frame) || frame.type !== "view-output") return;
  if (!("clientId" in frame) || typeof frame.clientId !== "string" || !("data" in frame) || typeof frame.data !== "string") return;
  return { id: frame.clientId, text: Buffer.from(frame.data, "base64").toString() };
}

async function attachViews(socket: Socket): Promise<void> {
  const first = await readFirstFrame(socket);
  assert.ok(first.value && typeof first.value === "object" && "token" in first.value && first.value.token === token);
  sendFrame(socket, { version: RUNTIME_PROTOCOL_VERSION, type: "ack", sessionId, independentViews: true });
  const output = new Map<string, string>();
  const views = ["auto", "classic", "tui"];
  await new Promise<void>((done, reject) => {
    const channel = new JsonFrameChannel(socket, frame => {
      const view = viewText(frame);
      if (!view) return;
      const text = (output.get(view.id) ?? "") + view.text;
      output.set(view.id, text);
      if (/opentui|unhandled rejection|uncaught error/i.test(text)) return reject(new Error("renderer error"));
      if (!views.every(id => output.get(id)?.includes("fixture"))) return;
      sendFrame(socket, { type: "shutdown" });
      done();
    }, reject, first.rest);
    socket.once("close", () => reject(new Error(`view closed before paint: ${[...output.keys()].join(", ")}`)));
    for (const ui of views) {
      channel.send({ type: "view-attach", clientId: ui, columns: 110, rows: 32, terminal: { ui, env: { TERM: "xterm-256color" } } });
    }
  });
}

async function verifyViews(): Promise<void> {
  const server = createServer();
  server.listen(socketPath);
  await once(server, "listening");
  let connection: Socket | undefined;
  const painted = new Promise<void>((resolvePaint, reject) => {
    server.once("connection", socket => {
      connection = socket;
      void attachViews(socket).then(resolvePaint, reject);
    });
  });
  const child = spawn(executable, ["--tui", "--provider", "ollama", "--model", "fixture"], {
    cwd: directory, windowsHide: true, timeout: 30_000,
    env: { ...env, CLAI_RUNTIME_CHILD: "1", CLAI_RUNTIME_SESSION_ID: sessionId, CLAI_RUNTIME_INDEPENDENT_VIEWS: "1",
      CLAI_RUNTIME_SOCKET: socketPath, CLAI_RUNTIME_TOKEN: token },
  });
  let stderr = "";
  child.stdout.resume();
  child.stderr.on("data", bytes => { stderr += bytes.toString(); });
  const exited = once(child, "exit").then(([code]) => {
    assert.equal(code, 0, `exit ${code}: ${stderr}`);
    assert.ok(connection, "the executable never attached");
  });
  try {
    await Promise.all([painted, exited]);
    assert.doesNotMatch(stderr, /opentui|unhandled rejection|uncaught error/i);
  } finally {
    if (child.exitCode === null) child.kill();
    connection?.destroy();
    server.close();
  }
}

try {
  verifyHelp();
  await verifyViews();
  console.log("Classic-only Windows: help, legacy flags, auto/classic/tui views and clean exit passed");
} finally {
  await rm(directory, { recursive: true, force: true });
}
