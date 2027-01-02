import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createSubagentProject } from "../helpers/subagent-project.js";
import { getActiveProjectRoot, setActiveProjectRoot } from "../../src/agent/project-root.js";
import { createCurrentAgentPort } from "../../src/app/adapters/current-agent-adapter.js";
import { createToolRouting } from "../../src/agent/turn/tool-routing.js";
import { composeTurnMessages } from "../../src/agent/turn/setup/turn-messages.js";
import { orchestrationContext } from "../../src/agent/subagents/tools.js";
import type { Identity } from "../../src/identity.js";
import * as config from "../../src/store/config.js";
import type { CompletionRequest, CompletionResult } from "../../src/types.js";
import { createCompositionRoot } from "../../src/ui-core/bootstrap/composition-root.js";
import { attachCommandHandlers } from "../../src/ui-core/commands/command-handlers.js";

const stream = vi.hoisted(() => vi.fn<(request: CompletionRequest) => Promise<CompletionResult>>());
vi.mock("../../src/llm/router.js", async original => ({
  ...await original<typeof import("../../src/llm/router.js")>(), streamWithProvider: stream,
}));
vi.mock("../../src/commands/providers.js", () => ({ ensureProviderConfigured: async () => undefined }));

const route = { provider: "openai", model: "gpt-4.1" } as const;
const task = "Check the local documentation and examples for inconsistent terminology, then summarize each section.";
const ultra = { enabled: true, effort: "max", ultra: true } as const;

function servicesFor(identity: Identity) {
  const project = createSubagentProject();
  const previousCwd = process.cwd();
  const previousRoot = getActiveProjectRoot();
  process.chdir(project.cwd);
  setActiveProjectRoot(project.cwd);
  onTestFinished(() => {
    process.chdir(previousCwd);
    setActiveProjectRoot(previousRoot);
    project.dispose();
  });
  const services = createCompositionRoot({
    ...route, identity, mode: "agent", agent: createCurrentAgentPort(), noHistory: true,
    persistence: { async saveSession() {}, async loadPlan() { return undefined; }, async savePlan() {}, async deletePlan() {} },
  });
  attachCommandHandlers(services);
  onTestFinished(() => services.dispose());
  return services;
}

function checkContext(context: string, identity: Identity) {
  expect(context).toContain("ORCHESTRATION: ON");
  expect(context).toMatch(/baseline.*subagent\.start/);
  expect(context).toMatch(/questions.*brief research.*small/i);
  if (identity === "hacker") expect(context).toContain("HACKER PHASE: idle");
  else expect(context).not.toContain("HACKER PHASE");
}

function checkRoute(names: string[], identity: Identity, enabled: boolean) {
  expect(names.includes("turn.end")).toBe(identity === "hacker");
  expect(names.includes("subagent.integrate")).toBe(enabled && identity === "developer");
  expect(names.includes("subagent.reviewDone")).toBe(enabled && identity === "hacker");
  expect(names.includes("orchestration.status")).toBe(enabled && identity === "hacker");
  expect(names.filter(name => name === "subagent.start")).toHaveLength(enabled ? 1 : 0);
  if (!enabled) expect(names.some(name => name.startsWith("subagent."))).toBe(false);
}

function captureRequests() {
  const sent: Pick<CompletionRequest, "messages" | "tools" | "thinking">[] = [];
  stream.mockImplementation(async ({ messages, tools, thinking }) => {
    sent.push(structuredClone({ messages, tools, thinking }));
    return { ...route, text: "Here is the summary.", finishReason: "stop" };
  });
  return sent;
}

afterEach(() => { stream.mockReset(); });

it("keeps role names, schemas and instructions together until a new route is created", () => {
  const feature = vi.spyOn(config, "isHackerOrchestrationFeatureEnabled").mockReturnValue(true);
  onTestFinished(() => { feature.mockRestore(); });
  const input = { mode: "agent", identity: "hacker", mcpPresent: false, subagents: true, toolCalling: "auto", useCompactSystemPrompt: () => false } as const;
  const routing = createToolRouting(input);
  const names = routing.routeToolNames(route.provider, route.model);
  expect(names).toContain("subagent.reviewDone");
  feature.mockReturnValue(false);
  expect(routing.routeToolNames(route.provider, route.model)).toEqual(names);
  const tools = routing.selectToolDefs(true, false, route.provider, route.model);
  checkRoute(tools?.map(tool => tool.name) ?? [], "hacker", true);
  expect(routing.buildStableSystemContent(false, route.provider, route.model)).not.toContain("subagent.integrate");
  expect(createToolRouting(input).routeToolNames(route.provider, route.model)).not.toContain("subagent.reviewDone");
});

describe.each(["developer", "hacker"] as const)("%s orchestration", identity => {
  it("routes the very first Ultra request and respects explicit OFF on the next request", async () => {
    const { session, commands } = servicesFor(identity);
    const sent = captureRequests();
    expect(await commands.dispatch({ name: "effort", args: "ultra" })).toBe(true);
    expect(session.subagents.enabled).toBe(true);
    await session.submit(task);
    const first = sent[0];
    expect(first?.thinking).toMatchObject({ enabled: true });
    checkRoute(first?.tools?.map(tool => tool.name) ?? [], identity, true);
    const context = first?.messages.find(message => message.content.startsWith("REQUEST CONTEXT"));
    const directive = context?.content.split("\n").find(line => line.startsWith("ORCHESTRATION: ON"));
    checkContext(directive ?? "", identity);
    expect(await commands.dispatch({ name: "orchestration", args: "off" })).toBe(true);
    expect(session.subagents.enabled).toBe(false);
    expect(session.getState().thinking).toMatchObject(ultra);
    await session.submit("What does the summary mean?");
    const last = sent.at(-1)!;
    checkRoute(last.tools?.map(tool => tool.name) ?? [], identity, false);
    expect(last.messages.filter(message => message.content.startsWith("REQUEST CONTEXT")).at(-1)?.content).toContain("ORCHESTRATION: OFF");
    expect(session.subagents.list()).toHaveLength(0);
  });

  it("isolates restored Ultra, manual ON and non-orchestrated sessions", async () => {
    const { session, commands } = servicesFor(identity);
    session.loadHistory([], { ...route, sessionId: `first-${identity}`, identity, thinking: ultra });
    expect(session.subagents.enabled).toBe(true);
    await commands.dispatch({ name: "effort", args: "high" });
    expect(session.subagents.enabled).toBe(false);
    await commands.dispatch({ name: "orchestrator", args: "on" });
    await commands.dispatch({ name: "effort", args: "ultra" });
    await commands.dispatch({ name: "effort", args: "high" });
    expect(session.subagents.enabled).toBe(true);
    session.loadHistory([], { ...route, sessionId: `second-${identity}`, identity });
    expect(session.subagents.enabled).toBe(false);
  });

  it.each([true, false])("keeps role and direct-work rules with compact=%s on native and text routes", compact => {
    for (const enabled of [true, false]) {
      const routing = createToolRouting({ mode: "agent", identity, mcpPresent: false, subagents: enabled, toolCalling: "auto", useCompactSystemPrompt: () => compact });
      const context = orchestrationContext(enabled, undefined, 3, identity === "hacker" ? { live: 0, capacity: 3 } : undefined);
      for (const native of [true, false]) {
        const system = routing.buildStableSystemContent(native, route.provider, route.model);
        const names = routing.routeToolNames(route.provider, route.model);
        checkRoute(names, identity, enabled);
        expect(system.includes("subagent.start")).toBe(enabled);
        if (identity === "hacker") expect(system).not.toContain("subagent.integrate");
        const { messages } = composeTurnMessages({
          prompt: task, displayPrompt: undefined, images: undefined, history: undefined, identity, mode: "agent",
          systemSections: ["optional context ".repeat(2000), context], selectedSkillNames: [], nativeToolsActive: native,
          inputTokenBudget: 1024, stableSystemContent: () => system, instructionsBlock: undefined, skillsBlock: undefined, plan: undefined, planApproved: false,
        });
        expect(messages.some(message => message.content.includes(context))).toBe(true);
        if (enabled) checkContext(context, identity);
        else expect(context).toContain("ORCHESTRATION: OFF");
      }
    }
  });
});

function toolReply(id: string, name: string, args: Record<string, unknown>): CompletionResult {
  return { ...route, text: "", finishReason: "tool_calls", toolCalls: [{ id, name, args }] };
}

function documentationReport(identity: Identity) {
  if (identity === "developer") return "Status: complete\n## Findings\nThe preferred term is notebook.\n## Evidence\nexamples.md:1 defines it.\n## Next steps\nNone.\n## Coverage gaps\nNone.";
  return ["Status: complete", "## Summary", "The preferred term is notebook. examples.md:1 defines it.",
    "## Gaps", "None.", "## Chains", "None.", "## Duplicates", "None.", "## Debrief",
    "FALSIFIED_CLAIMS: []", "OBSERVED_DELTAS: []", "ADJACENT_PIVOTS: []", "SPINOFF_SURFACES: []", "CREATED_FILES: []"].join("\n");
}

it.each(["developer", "hacker"] as const)("dispatches a document review on the first %s turn, then answers a small follow-up directly", async identity => {
  const { session, commands } = servicesFor(identity);
  writeFileSync("README.md", "Check examples.md for preferred terminology.");
  writeFileSync("examples.md", "Preferred term: notebook.");
  const role = identity === "hacker" ? { role: "hacker_reviewer", targetDir: process.cwd() } : {};
  const assignment = { title: "Review examples", prompt: "Read examples.md and report the preferred term.", ...role };
  const events: string[] = [];
  const answer = { ...route, text: "The preferred term is notebook.", finishReason: "stop" } as const;
  stream.mockResolvedValueOnce(toolReply("baseline", "fs.read", { path: "README.md" }));
  stream.mockImplementation(async ({ tools, messages }) => {
    const parent = tools?.some(tool => tool.name === "subagent.start");
    const result = messages.filter(message => message.role === "tool").at(-1)?.content;
    if (!parent) {
      if (!result) return toolReply("example", "fs.read", { path: resolve("examples.md") });
      events.push(result.includes("Preferred term: notebook.") ? "worker read example" : result.slice(0, 240));
      return { ...answer, text: documentationReport(identity) };
    }
    if (!events.length && result?.includes("Check examples.md")) {
      events.push("parent read baseline");
      return toolReply("delegate", "subagent.start", assignment);
    }
    if (!messages.some(message => message.content.includes("examples.md:1 defines it"))) return { ...answer, text: "Waiting for the example review." };
    const review = session.subagents.activeReview();
    if (review) return toolReply("review", "subagent.reviewDone", { id: review.id, attempt: review.attempt, verdict: "accepted" });
    events.push("parent received evidence");
    return identity === "hacker" ? toolReply("finish", "turn.end", { reason: "4", summary: answer.text }) : answer;
  });
  await commands.dispatch({ name: "effort", args: "ultra" });
  await session.submit(task);
  expect(session.subagents.list()).toHaveLength(1);
  await vi.waitFor(() => {
    expect(session.getState().running).toBe(false);
    expect(events).toEqual(["parent read baseline", "worker read example", "parent received evidence"]);
  }, { timeout: 10_000 });
  expect(session.subagents.list()).toMatchObject([{ title: assignment.title, status: "completed", attempt: 1, ...role }]);
  expect(session.subagents.pendingResults()).toEqual([]);
  const direct = identity === "hacker" ? toolReply("follow-up", "turn.end", { reason: "4", summary: answer.text }) : answer;
  stream.mockReset().mockResolvedValue(direct);
  await session.submit("What term did you find?");
  expect(stream).toHaveBeenCalledOnce();
  expect(session.subagents.enabled).toBe(true);
  expect(session.subagents.list()).toMatchObject([{ status: "completed", attempt: 1 }]);
}, 20_000);
