import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentPort, RunTurnHandlers, RunTurnRequest } from "../../src/app/ports/agent-port.js";
import type { PersistencePort } from "../../src/app/ports/persistence-port.js";
import type { SessionPolicy } from "../../src/agent/session-policy.js";
import { createTurnOutcome } from "../../src/agent/turn-outcome.js";
import { createToolRouting } from "../../src/agent/turn/tool-routing.js";
import type { Identity } from "../../src/identity.js";
import { updateConfig } from "../../src/store/config.js";
import type { SuccessfulRequestSnapshot } from "../../src/types.js";
import {
  createCompositionRoot,
  type AppServices,
} from "../../src/ui-core/bootstrap/composition-root.js";
import { detectCapabilities } from "../../src/ui-core/bootstrap/capabilities.js";

const PROVIDER = "nvidia" as const;
const MODEL = "openai/gpt-oss-20b";

function fakePersistence(): PersistencePort {
  return {
    async saveSession() {},
    async loadPlan() {
      return undefined;
    },
    async savePlan() {},
    async deletePlan() {},
  };
}

function prefixFor(
  identity: Identity,
  mode: "agent" | "plan" | "ask" = "agent",
  mcpPresent = false,
): { systemPrompt: string; toolsJson: string; toolNames: string[] } {
  const routing = createToolRouting({
    mode,
    identity,
    mcpPresent,
    subagents: false,
    toolCalling: "native",
    useCompactSystemPrompt: () => false,
  });
  const systemPrompt = routing.buildStableSystemContent(true, PROVIDER, MODEL);
  const tools = routing.selectToolDefs(true, false, PROVIDER, MODEL) ?? [];
  return {
    systemPrompt,
    toolsJson: JSON.stringify(tools),
    toolNames: tools.map((tool) => tool.name),
  };
}

interface RecordedTurn {
  readonly request: RunTurnRequest;
  readonly prefix: { systemPrompt: string; toolsJson: string; toolNames: string[] };
  readonly session: SessionPolicy | undefined;
}

function buildHarness(): {
  services: AppServices;
  turns: RecordedTurn[];
  snapshots: SuccessfulRequestSnapshot[];
} {
  const turns: RecordedTurn[] = [];
  const snapshots: SuccessfulRequestSnapshot[] = [];
  const agent: AgentPort = {
    reportsModelSubmission: true,
    requestPrefix({ provider, model, mode, identity }, session) {
      const routing = createToolRouting({
        mode,
        identity: identity ?? session.identity,
        mcpPresent: false,
        subagents: session.subagents?.enabled ?? false,
        toolCalling: "native",
        useCompactSystemPrompt: () => false,
      });
      return {
        systemPrompt: routing.buildStableSystemContent(true, provider, model),
        tools: routing.selectToolDefs(true, false, provider, model),
        thinking: undefined,
      };
    },
    async runTurn(request, handlers: RunTurnHandlers) {
      const identity = request.identity ?? handlers.session?.identity ?? "developer";
      const prefix = prefixFor(identity, request.mode);
      turns.push({ request, prefix, session: handlers.session });
      const snapshot: SuccessfulRequestSnapshot = {
        provider: request.provider ?? PROVIDER,
        model: request.model ?? MODEL,
        messages: [
          { role: "system", content: prefix.systemPrompt },
          { role: "user", content: request.prompt },
        ],
        tools: JSON.parse(prefix.toolsJson) as SuccessfulRequestSnapshot["tools"],
      };
      snapshots.push(snapshot);
      handlers.onSuccessfulRequest?.(snapshot);
      return createTurnOutcome({
        status: "succeeded",
        answer: "done",
        steps: 1,
        remainingCriteria: [],
      });
    },
  };
  const services = createCompositionRoot({
    agent,
    persistence: fakePersistence(),
    capabilities: detectCapabilities({
      env: {},
      stdoutIsTTY: true,
      stdinIsTTY: true,
      columns: 120,
      rows: 40,
    }),
  });
  services.session.setProvider(PROVIDER);
  services.session.setModel(MODEL);
  return { services, turns, snapshots };
}

describe("tool routing identity cache invariants", () => {
  it.each(["developer", "hacker"] as const)("keeps %s prefix and tools byte-identical across calls", (identity) => {
    const first = prefixFor(identity);
    const second = prefixFor(identity);
    const plan = prefixFor(identity, "plan");
    expect(second.systemPrompt).toBe(first.systemPrompt);
    expect(second.toolsJson).toBe(first.toolsJson);
    expect(plan.systemPrompt).toBe(first.systemPrompt);
    expect(plan.toolsJson).toBe(first.toolsJson);
    expect(first.systemPrompt.length).toBeGreaterThan(1000);
  });

  it("changes the prefix and the two developer tool descriptions between identities", () => {
    const developer = prefixFor("developer", "agent", true);
    const hacker = prefixFor("hacker", "agent", true);
    expect(developer.systemPrompt).not.toBe(hacker.systemPrompt);
    expect(developer.toolNames).not.toContain("turn.end");
    expect(hacker.toolNames).toContain("turn.end");
    expect(hacker.toolNames.filter(name => name.startsWith("findings."))).toEqual([
      "findings.add", "findings.update", "findings.move", "findings.list",
    ]);
    expect(hacker.toolNames.filter(name => name !== "turn.end" && !name.startsWith("findings.")))
      .toEqual(developer.toolNames.filter(name => !/^(plan|task)\./.test(name)));
    expect(hacker.systemPrompt + hacker.toolsJson).not.toMatch(/plan\.create|task\.update|ask mode|plan mode|parentTaskId/i);
    expect(developer.systemPrompt + developer.toolsJson).not.toContain("findings.");
    expect(developer.toolsJson).not.toBe(hacker.toolsJson);
    expect(developer.toolsJson).toContain("Owned SSH/Python/interactive REPL");
    expect(developer.toolsJson).not.toContain("msfconsole");
    expect(hacker.toolsJson).toContain("Owned SSH/Python/msfconsole REPL");
    expect(developer.toolsJson).toContain("Built-ins (chrome, firefox, and configured local servers)");
    expect(hacker.toolsJson).toContain("Built-ins (chrome, firefox, caido, zap)");
  });

  it("keys compact prompt modes by identity, provider, and model", () => {
    const modes = new Map<string, boolean>([
      [JSON.stringify(["developer", PROVIDER, MODEL]), true],
      [JSON.stringify(["hacker", PROVIDER, MODEL]), false],
    ]);
    const developerRouting = createToolRouting({
      mode: "agent",
      identity: "developer",
      mcpPresent: false,
      subagents: false,
      toolCalling: "native",
      useCompactSystemPrompt: () => false,
      compactPromptModes: modes,
    });
    const hackerRouting = createToolRouting({
      mode: "agent",
      identity: "hacker",
      mcpPresent: false,
      subagents: false,
      toolCalling: "native",
      useCompactSystemPrompt: () => false,
      compactPromptModes: modes,
    });
    const developer = developerRouting.buildStableSystemContent(true, PROVIDER, MODEL);
    const hacker = hackerRouting.buildStableSystemContent(true, PROVIDER, MODEL);
    expect(developer).not.toContain("IDENTITY — SOFTWARE ENGINEER & ARCHITECT");
    expect(hacker).toContain("IDENTITY — AUTONOMOUS HACKER / OFFENSIVE SECURITY");
  });
});

describe("session identity switch cache continuity", () => {
  beforeEach(() => {
    updateConfig({ disableKeychain: true, defaultIdentity: "developer" });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    updateConfig({ defaultIdentity: "developer" });
  });

  it("invalidates the snapshot on switch, clears the security reminder for developer, and caches stably on the new prefix", async () => {
    const { services, turns } = buildHarness();
    try {
      services.session.setIdentity("hacker");
      await services.session.submit("recon step one");
      expect(turns).toHaveLength(1);
      expect(turns[0]!.request.identity).toBe("hacker");
      expect(turns[0]!.request.previousSuccessfulRequest).toBeUndefined();
      const hackerPolicy = turns[0]!.session;
      expect(hackerPolicy?.identity).toBe("hacker");
      hackerPolicy!.securityReminder = { lastBucket: 1 };
      hackerPolicy!.planContextTracker = { emit() {} };

      services.session.setIdentity("developer");
      expect(hackerPolicy!.securityReminder).toBeUndefined();
      expect(hackerPolicy!.planContextTracker).toBeUndefined();

      await services.session.submit("fix the failing test");
      expect(turns).toHaveLength(2);
      expect(turns[1]!.request.identity).toBe("developer");
      expect(turns[1]!.request.previousSuccessfulRequest).toBeUndefined();
      expect(turns[1]!.prefix.systemPrompt).not.toBe(turns[0]!.prefix.systemPrompt);

      services.session.setMode("plan");
      await services.session.submit("plan the fix");
      expect(turns).toHaveLength(3);
      expect(turns[2]!.request.mode).toBe("plan");
      expect(turns[2]!.request.identity).toBe("developer");
      expect(turns[2]!.request.previousSuccessfulRequest).toBeDefined();
      expect(turns[2]!.prefix.systemPrompt).toBe(turns[1]!.prefix.systemPrompt);
      expect(turns[2]!.prefix.toolsJson).toBe(turns[1]!.prefix.toolsJson);

      services.session.setMode("agent");
      await services.session.submit("continue the fix");
      expect(turns).toHaveLength(4);
      expect(turns[3]!.request.mode).toBe("agent");
      expect(turns[3]!.request.previousSuccessfulRequest).toBeDefined();
      expect(turns[3]!.prefix.systemPrompt).toBe(turns[1]!.prefix.systemPrompt);
      expect(turns[3]!.prefix.toolsJson).toBe(turns[1]!.prefix.toolsJson);

      services.session.setIdentity("hacker");
      await services.session.submit("test the next surface");
      expect(turns).toHaveLength(5);
      expect(turns[4]!.request.identity).toBe("hacker");
      expect(turns[4]!.request.previousSuccessfulRequest).toBeUndefined();
      expect(turns[4]!.prefix.systemPrompt).toBe(turns[0]!.prefix.systemPrompt);
      expect(turns[4]!.prefix.toolsJson).toBe(turns[0]!.prefix.toolsJson);
      expect(turns[4]!.prefix.toolsJson).not.toBe(turns[1]!.prefix.toolsJson);
    } finally {
      services.dispose();
    }
  });
});
