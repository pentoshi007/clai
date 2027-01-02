import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CompletionRequest } from "../../src/types.js";
import type { SubagentRun, SubagentWorkerInput } from "../../src/agent/subagents/types.js";
import { HACKER_ROLES, type HackerSubagentRole } from "../../src/agent/subagents/hacker-types.js";
import { normalizeScope } from "../../src/agent/subagents/scope.js";
import type { Identity } from "../../src/identity.js";
import { PLAN_TOOL_NAMES } from "../../src/tools/definitions.js";
import { FINDING_TOOL_NAMES } from "../../src/tools/definitions/findings.js";
import { ALL_SUBAGENT_TOOL_NAMES } from "../../src/tools/definitions/subagents.js";

const streamMock = vi.hoisted(() => vi.fn());
const dialect = vi.hoisted(() => ({ value: "openai" }));

vi.mock("../../src/llm/router.js", () => ({ streamWithProvider: streamMock }));
vi.mock("../../src/llm/capability/tool-dialect.js", () => ({ resolveToolDialect: () => dialect.value }));
vi.mock("../../src/store/context-limits.js", () => ({ customContextLimit: () => undefined }));

import { runSubagent } from "../../src/agent/subagents/worker.js";

const PARENT_ONLY_NAMES = [...PLAN_TOOL_NAMES, ...FINDING_TOOL_NAMES, ...ALL_SUBAGENT_TOOL_NAMES, "turn.end", "agent.handoff"];
const PARENT_ONLY_TEXT = new RegExp(`\\b(?:${PARENT_ONLY_NAMES.map((name) => name.replace(".", "[._]")).join("|")})\\b|SUBAGENT INDEX|delegat`, "i");
const INDEX_TITLE = "parent-only sibling title";

type ChildKind = { readonly label: string; readonly identity: Identity; readonly mode?: "research" | "implement"; readonly role?: HackerSubagentRole };

const CHILDREN: readonly ChildKind[] = [
  { label: "developer research", identity: "developer", mode: "research" },
  { label: "developer implement", identity: "developer", mode: "implement" },
  { label: "hacker research", identity: "hacker", mode: "research" },
  { label: "hacker implement", identity: "hacker", mode: "implement" },
  ...HACKER_ROLES.map((role) => ({ label: role, identity: "hacker" as const, role })),
];

let root: string;

function childInput(kind: ChildKind, signal: AbortSignal): SubagentWorkerInput {
  const run: SubagentRun = {
    id: `surface-${kind.label.replace(/\W+/g, "-")}`, parentSessionId: "surface-parent", attempt: 1, title: "Surface check",
    prompt: "Check the child surface", cwd: root, provider: "openai", model: "gpt-4.1", status: "running",
    createdAt: 1, updatedAt: 1, events: [],
    ...(kind.mode ? { mode: kind.mode } : {}),
    ...(kind.mode === "implement" ? { scope: normalizeScope(["src/example.ts"], root) } : {}),
    ...(kind.role ? {
      role: kind.role, targetDir: root, targetScope: {
        surfaceIds: ["S-001"], hosts: ["api.example.test"], routePrefixes: ["/"], vulnFamilies: ["idor"],
        accountIds: [], leaseMode: "read_only" as const, requiresBrowser: false, requiresOtpMail: false,
      },
    } : {}),
  };
  const workspace = kind.mode === "implement" ? { isolation: "shared" as const, source: root, checkout: root, cwd: root } : undefined;
  return { run, identity: kind.identity, signal, emit: () => undefined, authorize: async () => true, ...(workspace ? { workspace } : {}) };
}

async function firstRequest(kind: ChildKind): Promise<CompletionRequest> {
  const controller = new AbortController();
  let captured: CompletionRequest | undefined;
  streamMock.mockImplementation(async (request: CompletionRequest) => {
    captured ??= structuredClone({ ...request, signal: undefined, onGenerationProgress: undefined });
    controller.abort();
    throw new Error("captured");
  });
  await runSubagent(childInput(kind, controller.signal)).catch(() => undefined);
  expect(captured).toBeDefined();
  return captured!;
}

beforeEach(() => {
  streamMock.mockReset();
  root = realpathSync(mkdtempSync(join(tmpdir(), "clai-child-surface-")));
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src/example.ts"), "export const answer = 42;\n");
  mkdirSync(join(root, ".clai-orchestration"), { recursive: true });
  writeFileSync(join(root, ".clai-orchestration/agents.jsonl"), `${JSON.stringify({ id: "11111111-1111-4111-8111-111111111111", title: INDEX_TITLE })}\n`);
});

afterEach(() => {
  dialect.value = "openai";
  rmSync(root, { recursive: true, force: true });
});

describe.each(["openai", "none"])("child request surface (%s tool dialect)", (toolDialect) => {
  it.each(CHILDREN.map((kind) => [kind.label, kind] as const))("%s gets no parent-only tools, index or delegation text", async (_label, kind) => {
    dialect.value = toolDialect;
    const request = await firstRequest(kind);
    const toolNames = (request.tools ?? []).map((tool) => tool.name);
    expect(toolNames.filter((name) => PARENT_ONLY_NAMES.includes(name))).toEqual([]);
    const systemText = request.messages.filter((message) => message.role === "system").map((message) => message.content).join("\n");
    expect(systemText.match(PARENT_ONLY_TEXT)).toBeNull();
    expect(JSON.stringify(request.messages)).not.toContain(INDEX_TITLE);
  });
});
