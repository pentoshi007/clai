import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { userMcpConfigPath } from "../../src/mcp/config-file.js";
import { McpRuntime } from "../../src/mcp/runtime.js";
import { createCompositionRoot, type AppServices } from "../../src/ui-core/bootstrap/composition-root.js";
import { detectCapabilities } from "../../src/ui-core/bootstrap/capabilities.js";
import { attachCommandHandlers } from "../../src/ui-core/commands/command-handlers.js";

const BROKEN = '{\n  "servers": {\n    "old": { "command": "old-server" }\n  \n';
const KEY = "fixture-context7-key";
let home: string;
let path: string;
let app: AppServices;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "clai-mcp-repair-"));
  path = userMcpConfigPath(home);
  mkdirSync(dirname(path), { recursive: true });
  const mcp = new McpRuntime({ managerOptions: {
    discovery: { homeDir: home, workspaceFolder: join(home, "project"), env: { CLAI_MCP_BUILTINS: "off" } },
    transportFactory: ({ config }) => ({
      kind: config.transport, async start() {}, async close() {}, async notify() {}, setProtocolVersion() {}, sessionId: () => undefined,
      async request({ id, method }) {
        const result = method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: {} } : { tools: [{ name: "info" }] };
        return { jsonrpc: "2.0", id, result };
      },
    }),
  } });
  app = createCompositionRoot({
    mcp, noHistory: true,
    persistence: { async saveSession() {}, async loadPlan() { return undefined; }, async savePlan() {}, async deletePlan() {} },
    capabilities: detectCapabilities({ env: {}, stdoutIsTTY: true, stdinIsTTY: true, columns: 110, rows: 35 }),
  });
  attachCommandHandlers(app);
});

afterEach(async () => {
  await app.mcp.closeAll();
  app.dispose();
  rmSync(home, { recursive: true, force: true });
});

async function choose(label: string): Promise<string> {
  const state = await vi.waitFor(() => {
    const overlay = app.overlay.getState();
    if (overlay.kind !== "question") throw new Error(`Expected a choice, got ${overlay.kind}`);
    expect(overlay.request.questions[0]!.options.map((option) => option.label)).toContain(label);
    return overlay;
  });
  app.overlay.answerQuestions([{ selected: [label] }]);
  return state.request.questions[0]!.question;
}

async function edit(change: (text: string) => string): Promise<string> {
  const state = await vi.waitFor(() => {
    const overlay = app.overlay.getState();
    if (overlay.kind !== "text-editor") throw new Error(`Expected the editor, got ${overlay.kind}`);
    return overlay;
  });
  app.overlay.answerTextEditor(change(state.request.initialValue ?? ""));
  return state.request.prompt;
}

async function enterKey(): Promise<void> {
  await choose("Enter value");
  await vi.waitFor(() => expect(app.overlay.getState().kind).toBe("secret"));
  app.overlay.answerSecret(KEY);
}

function serverNames(): string[] {
  return Object.keys(JSON.parse(readFileSync(path, "utf8")).servers);
}

async function enterSlack(): Promise<void> {
  for (const [title, value] of [["SLACK_BOT_TOKEN", KEY], ["SLACK_TEAM_ID", "T123"]] as const) {
    await vi.waitFor(() => expect(app.overlay.getState()).toMatchObject({ kind: "secret", request: { title: expect.stringContaining(title) } }));
    app.overlay.answerSecret(value);
  }
}

const add = (name: string) => app.commands.dispatch({ name: "mcp", args: `add ${name}` });

it.each(["", "\n", "\uFEFF{}"])("adds a server when the config file holds %j", async (text) => {
  writeFileSync(path, text);
  const added = add("context7");
  await enterKey();
  await added;
  expect(serverNames()).toEqual(["context7"]);
});

it("lists a damaged config in the menu and lets the user correct it in place", async () => {
  writeFileSync(path, BROKEN);
  await app.commands.dispatch({ name: "mcp", args: "" });
  const picker = app.overlay.getState();
  if (picker.kind !== "picker") throw new Error("Expected the MCP menu");
  const row = picker.request.options.find((option) => option.label.startsWith("fix "));
  expect(row).toMatchObject({ group: "Needs attention", label: expect.stringContaining("mcp.json") });
  app.overlay.selectPicker(row!.value);
  expect(await choose("Fix it here")).toContain("line 5, column 1: expected a comma or closing bracket");
  await edit((text) => `${text} }`);
  expect(await edit((text) => `${text} }`)).toContain("expected a comma or closing bracket");
  await vi.waitFor(() => expect(app.mcp.getState().snapshot.statuses.map(({ name }) => name)).toContain("old"));
  expect(serverNames()).toEqual(["old"]);
  expect(app.mcp.getState().snapshot.unreadable).toEqual([]);
});

it("starts a new config, keeps the damaged one as a backup and finishes adding the server", async () => {
  writeFileSync(path, BROKEN);
  const added = add("slack");
  expect(app.overlay.getState().kind).not.toBe("secret");
  await choose("Start a new file");
  await enterSlack();
  await added;
  expect(serverNames()).toEqual(["slack"]);
  const backup = readdirSync(dirname(path)).find((name) => name.startsWith("mcp.json.invalid-"));
  expect(readFileSync(join(dirname(path), backup!), "utf8")).toBe(BROKEN);
});

it("keeps an optional key already entered when the config turns out to be damaged", async () => {
  writeFileSync(path, BROKEN);
  const added = add("context7");
  await enterKey();
  await choose("Start a new file");
  await added;
  expect(serverNames()).toEqual(["context7"]);
  expect(app.mcp.getState().snapshot.statuses).toMatchObject([{ name: "context7", status: "ready" }]);
});

it("changes nothing when the repair is cancelled", async () => {
  writeFileSync(path, BROKEN);
  const added = add("slack");
  await vi.waitFor(() => expect(app.overlay.getState().kind).toBe("question"));
  app.overlay.answerQuestions(undefined);
  await added;
  expect(readFileSync(path, "utf8")).toBe(BROKEN);
  expect(app.overlay.getState().kind).toBe("none");
});

it("does not overwrite a config that changed while it was being corrected", async () => {
  writeFileSync(path, BROKEN);
  const added = add("slack");
  await choose("Fix it here");
  await vi.waitFor(() => expect(app.overlay.getState().kind).toBe("text-editor"));
  const newer = '{ "servers": { "newer": { "command": "newer" } } }';
  writeFileSync(path, newer);
  await edit((text) => `${text} } }`);
  await vi.waitFor(() => expect(app.overlay.getState()).toMatchObject({ kind: "text-editor", request: { prompt: expect.stringContaining("changed while you were editing") } }));
  expect(readFileSync(path, "utf8")).toBe(newer);
  app.overlay.answerTextEditor(undefined);
  await enterSlack();
  await added;
  expect(serverNames()).toEqual(["newer", "slack"]);
});
