import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act, createElement } from "react";
import { testRender } from "@opentui/react/test-utils";
import { App } from "../../src/tui-v2/app/App.js";
import { createCompositionRoot } from "../../src/ui-core/bootstrap/composition-root.js";
import { detectCapabilities } from "../../src/ui-core/bootstrap/capabilities.js";
import { handleScope } from "../../src/ui-core/commands/scope-commands.js";
import { ServicesProvider } from "../../src/ui-core/react/providers.js";
import { getSessionScopePath, loadScopeForSession, resetScopeCache, scopeTargetStatus } from "../../src/store/scope.js";

const scopeDir = await mkdtemp(join(tmpdir(), "clai-native-scope-"));
process.env.CLAI_SCOPE_DIR = scopeDir;
const services = createCompositionRoot({
  noHistory: true, provider: "openai", model: "test-model",
  persistence: { async saveSession() {}, async loadPlan() { return undefined; }, async savePlan() {}, async deletePlan() {} },
  capabilities: detectCapabilities({ env: { COLORTERM: "truecolor" }, stdoutIsTTY: true, stdinIsTTY: true, columns: 80, rows: 26 }),
});
const setup = await testRender(createElement(ServicesProvider, { services, children: createElement(App) }), {
  width: 80, height: 26, kittyKeyboard: false, useThread: false,
});

async function settle(action: () => unknown = () => undefined): Promise<string> {
  await act(async () => { await action(); });
  for (let frame = 0; frame < 3; frame += 1) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    await act(async () => { await setup.renderOnce(); });
  }
  return setup.captureCharFrame();
}

function editScope(): { done: Promise<void> } {
  return { done: handleScope(services, { name: "scope", args: "", context: "composer" }) };
}

const sessionId = services.session.sessionId;
try {
  let opening: ReturnType<typeof editScope>;
  const start = await settle(() => { opening = editScope(); });
  assert.match(start, /\[In scope \(0\)\]/);
  assert.match(start, /Excluded \(0\)/);
  await settle(() => setup.mockInput.typeText("*.lab.example"));
  const excluded = await settle(() => setup.renderer.stdin.emit("data", Buffer.from("\t")));
  assert.match(excluded, /In scope \(1\).*\[Excluded \(0\)\]/);
  await settle(() => setup.mockInput.typeText("*.private.lab.example"));
  const saved = await settle(() => setup.mockInput.pressEnter());
  assert.equal(services.overlay.getState().kind, "none", saved);
  await opening!.done;
  resetScopeCache();
  const scope = await loadScopeForSession(sessionId);
  assert.ok(scope);
  assert.deepEqual(scope.authorizedTargets, ["*.lab.example"]);
  assert.deepEqual(scope.excludedTargets, ["*.private.lab.example"]);
  assert.equal(scopeTargetStatus("api.lab.example", scope), "authorized");
  assert.equal(scopeTargetStatus("api.private.lab.example", scope), "excluded");
  assert.equal(scopeTargetStatus("lab.example", scope), "unlisted");

  const path = getSessionScopePath(sessionId);
  const before = await readFile(path, "utf8");
  await settle(() => { opening = editScope(); });
  await settle(() => setup.renderer.stdin.emit("data", Buffer.from("\t")));
  await settle(() => setup.mockInput.pressKey("a", { ctrl: true }));
  await settle(() => setup.mockInput.typeText("*.LAB.example."));
  const conflict = await settle(() => setup.mockInput.pressEnter());
  assert.equal(services.overlay.getState().kind, "scope-editor", conflict);
  assert.match(conflict, /both In scope and Excluded/);
  assert.match(conflict, /\*\.LAB\.example\./);
  assert.equal(await readFile(path, "utf8"), before);
  await settle(() => setup.mockInput.pressKey("d", { ctrl: true }));
  const corrected = await settle(async () => {
    setup.mockInput.pressEnter();
    await opening!.done;
  });
  assert.equal(services.overlay.getState().kind, "none", corrected);
  const repaired = await loadScopeForSession(sessionId);
  assert.deepEqual(repaired?.authorizedTargets, scope.authorizedTargets);
  assert.deepEqual(repaired?.excludedTargets, scope.excludedTargets);

  await settle(() => { opening = editScope(); });
  await settle(() => setup.mockInput.pressKey("r", { ctrl: true }));
  await settle(() => setup.mockInput.typeText("*"));
  const invalid = await settle(() => setup.mockInput.pressEnter());
  assert.equal(services.overlay.getState().kind, "scope-editor", invalid);
  assert.match(invalid, /Invalid target/);
  await settle(() => setup.mockInput.pressEscape());
  await opening!.done;
  assert.deepEqual(await loadScopeForSession(sessionId), repaired);
  console.log("Native scope editor passed");
} finally {
  setup.renderer.destroy();
  services.dispose?.();
  await rm(scopeDir, { recursive: true, force: true });
}
