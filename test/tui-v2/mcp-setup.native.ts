import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act, createElement } from "react";
import { testRender } from "@opentui/react/test-utils";
import { McpRuntime } from "../../src/mcp/runtime.js";
import { McpTransportError } from "../../src/mcp/transport.js";
import { App } from "../../src/tui-v2/app/App.js";
import { createCompositionRoot } from "../../src/ui-core/bootstrap/composition-root.js";
import { detectCapabilities } from "../../src/ui-core/bootstrap/capabilities.js";
import { attachCommandHandlers } from "../../src/ui-core/commands/command-handlers.js";
import { TOAST_ENTER_MS } from "../../src/ui-core/controllers/toast-controller.js";
import { ServicesProvider } from "../../src/ui-core/react/providers.js";

const root = mkdtempSync(join(tmpdir(), "clai-mcp-opentui-"));
const key = "fixture-local-key";
let authorized = false;
let certificateTrusted = true;
const mcp = new McpRuntime({ managerOptions: {
  discovery: { homeDir: root, workspaceFolder: root, env: {} },
  transportFactory: ({ config }) => {
    if (!certificateTrusted) throw new McpTransportError("network", "self-signed certificate in certificate chain");
    authorized = config.transport === "http" && config.headers.Authorization === key;
    return {
      kind: "http", async start() {}, async close() {}, async notify() {}, setProtocolVersion() {}, sessionId: () => undefined,
      async request({ id, method }) {
        const result = method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: {} } : { tools: [{ name: "zap_info" }] };
        return { jsonrpc: "2.0", id, result };
      },
    };
  },
} });
const services = createCompositionRoot({
  mcp, noHistory: true, provider: "openai", model: "test-model",
  persistence: { async saveSession() {}, async loadPlan() { return undefined; }, async savePlan() {}, async deletePlan() {} },
  capabilities: detectCapabilities({ env: {}, stdoutIsTTY: true, stdinIsTTY: true, columns: 110, rows: 35 }),
});
attachCommandHandlers(services);
const setup = await testRender(createElement(ServicesProvider, { services, children: createElement(App) }), {
  width: 110, height: 35, kittyKeyboard: true, useThread: false,
});
async function frame(action: () => void | Promise<void>, settleMs = 40) {
  await act(async () => {
    await action();
    await new Promise((resolve) => setTimeout(resolve, settleMs));
  });
  await act(async () => { await setup.flush(); });
  return setup.captureCharFrame();
}

try {
  let connecting: Promise<boolean>;
  const first = await frame(async () => {
    await mcp.ensureReady();
    connecting = services.commands.dispatch({ name: "mcp", args: "zap" });
  });
  assert.match(first, /https:\/\/localhost:8282/);
  assert.match(first, /http:\/\/127\.0\.0\.1:8282/);
  assert.match(first, /Secure Only/);
  const second = await frame(() => setup.mockInput.pressEnter());
  assert.match(second, /MCP SECURITY KEY/);
  assert.doesNotMatch(second, /value ›/);
  assert.match(second, /password ›\s*▎/);
  const masked = await frame(() => setup.mockInput.pasteBracketedText(key));
  assert.ok(!masked.includes(key));
  assert.ok(masked.includes("•".repeat(key.length)));
  const done = await frame(async () => {
    setup.mockInput.pressEnter();
    assert.equal(await connecting, true);
  });
  assert.ok(!done.includes(key));
  assert.equal(authorized, true);
  assert.equal(services.overlay.getState().kind, "none");
  assert.ok(done.includes("@mcp:zap"), done);
  certificateTrusted = false;
  const warning = await frame(async () => {
    await services.commands.dispatch({ name: "mcp", args: "reconnect zap" });
  }, TOAST_ENTER_MS + 80);
  assert.match(warning, /NODE_EXTRA_CA_CERTS/);
  assert.match(warning, /\/mcp\s+setup\s+zap/);
  assert.match(warning, /http:\/\/127\.0\.0\.1:8282/);
  assert.ok(!warning.includes(key));
  const sections = await frame(async () => {
    await services.commands.dispatch({ name: "mcp", args: "" });
  });
  assert.match(sections, /Tools in this chat/);
  assert.match(sections, /Needs attention/);
  assert.match(sections, /ctrl\+O manage server/);
  const filtered = await frame(() => setup.mockInput.typeText("zap"));
  assert.match(filtered, /filter: zap/);
  assert.match(filtered, /❯ .* zap/);
  const menu = await frame(() => setup.mockInput.pressKey("o", { ctrl: true }));
  assert.match(menu, /zap · error/);
  assert.match(menu, /type to filter/);
  assert.match(menu, /Change settings/);
  await frame(() => services.overlay.close());
  console.log("OpenTUI MCP setup passed");
} finally {
  await act(async () => {
    await mcp.closeAll();
    services.dispose();
    setup.renderer.destroy();
  });
  rmSync(root, { recursive: true, force: true });
}
