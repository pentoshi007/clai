import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpRuntime } from "../dist/mcp/runtime.js";

const dir = await mkdtemp(join(tmpdir(), "clai mcp smoke "));
const env = { CLAI_CHROME_PATH: dir, CLAI_FIREFOX_PATH: dir, CAIDO_URL: "invalid" };
const discovery = { workspaceFolder: dir, homeDir: dir, env };
const runtime = new McpRuntime({ managerOptions: { discovery } });
try {
  const state = await runtime.ensureReady();
  assert.equal(state.selection.mode, "off");
  assert.deepEqual([...runtime.serverNames(true)].sort(), ["caido", "chrome", "firefox", "zap"]);
  assert.equal(state.snapshot.statuses.length, 0);
  for (const [name, setting] of Object.entries({
    chrome: "CLAI_CHROME_PATH", firefox: "CLAI_FIREFOX_PATH", caido: "CAIDO_URL", zap: "ZAP_MCP_KEY",
  })) {
    const result = await runtime.agentEnable(name);
    assert.equal(result.ok, false);
    assert.ok(result.output.includes(setting), result.output);
  }
  assert.deepEqual(await readdir(dir), []);
  console.log("MCP defaults: discovery, lazy setup and missing prerequisites passed.");
} finally {
  await runtime.closeAll();
  await rm(dir, { recursive: true, force: true });
}
