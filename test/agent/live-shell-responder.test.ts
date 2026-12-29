import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { SessionController } from "../../src/app/controllers/session-controller.js";
import { createCurrentAgentPort } from "../../src/app/adapters/current-agent-adapter.js";
import { createCurrentJobsPort } from "../../src/app/adapters/current-jobs-adapter.js";
import { applyAppEvent } from "../../src/ui-core/state/transcript/apply-app-event.js";
import { EMPTY_TRANSCRIPT_STATE } from "../../src/ui-core/state/transcript-types.js";
import { RESPONDER_CONTEXT_PREFIX } from "../../src/agent/responder-context.js";
import { createPlan, loadPlan, savePlan } from "../../src/store/plan.js";
import { jobManager } from "../../src/tools/jobs.js";
import { launchFollowUp } from "../../src/tools/jobs/helpers.js";
import type { CompletionRequest, CompletionResult } from "../../src/types.js";

const stream = vi.hoisted(() => vi.fn<(request: CompletionRequest) => Promise<CompletionResult>>());
vi.mock("../../src/llm/router.js", async original => ({
  ...await original<typeof import("../../src/llm/router.js")>(), streamWithProvider: stream,
}));
vi.mock("../../src/commands/providers.js", async original => ({
  ...await original<typeof import("../../src/commands/providers.js")>(), ensureProviderConfigured: async () => undefined,
}));
vi.mock("../../src/llm/catalog-prefetch.js", () => ({ prefetchProviderCatalog: async () => undefined }));

const route = { provider: "openai", model: "gpt-4o-mini" } as const;
const command = `"${process.execPath}" run.cjs`;
const summary = "The original command finished and printed fixture-final.";

function call(id: string, name: string, args: Record<string, unknown>): CompletionResult {
  return { ...route, text: "", finishReason: "tool_calls", toolCalls: [{ id, name, args }] };
}

async function prepareSession(sessionId: string, manual: boolean) {
  const dir = await mkdtemp(join(tmpdir(), "clai-native-handoff-"));
  const terminal = Promise.withResolvers<void>();
  const offers: string[] = [];
  let state = EMPTY_TRANSCRIPT_STATE;
  const session = new SessionController({
    sessionId, ...route, agent: createCurrentAgentPort(), jobs: createCurrentJobsPort(),
    persistence: { async saveSession() {}, loadPlan, savePlan, async deletePlan() {} },
    confirm: { async confirmTool() { return true; }, async confirmPentest() { return false; } },
    emit(event) {
      state = applyAppEvent(state, event);
      if (event.type !== "foreground-shell" || !state.foregroundShellItemId) return;
      const item = state.byId.get(state.foregroundShellItemId);
      if (item?.kind !== "tool" || !item.foregroundJobId) return;
      offers.push(item.foregroundJobId);
      if (manual) jobManager.backgroundShell(sessionId, item.foregroundJobId);
    },
  });
  const unsubscribe = jobManager.subscribe(change => {
    if (change.type === "notification") terminal.resolve();
  });
  onTestFinished(async () => {
    session.dispose();
    unsubscribe();
    await jobManager.cancelAll(sessionId);
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(join(dir, "run.cjs"), `
    const timer = setInterval(() => {
      if (!require('node:fs').existsSync('finish')) return;
      console.log('fixture-final');
      clearInterval(timer);
    }, 25);
    setTimeout(() => process.exit(10), 12000).unref();
  `);
  const plan = createPlan({ sessionId, goal: "Check live output", taskTitles: ["Run the fixture"], detail: "Check once" });
  plan.status = "in_progress";
  plan.tasks[0]!.state = "in_progress";
  await savePlan(plan);
  return { session, dir, offers, terminal: terminal.promise };
}

function snapshot(request: CompletionRequest) {
  return { messages: structuredClone(request.messages), tools: JSON.stringify(request.tools), thinking: request.thinking };
}

it.each(["manual", "timeout"])("continues the real tool loop and consumes the %s handoff once", async mode => {
  const sessionId = `native-handoff-${mode}`;
  const manual = mode === "manual";
  const launch = manual ? { background: "never", timeoutMs: 6000 } : { timeoutMs: 1000 };
  const h = await prepareSession(sessionId, manual);
  const requests: ReturnType<typeof snapshot>[] = [];
  let linked: Awaited<ReturnType<typeof loadPlan>>;
  stream.mockImplementation(async request => {
    requests.push(snapshot(request));
    if (requests.length === 1) return call("foreground", "shell.exec", { command, cwd: h.dir, ...launch });
    const jobId = h.offers[0];
    if (!jobId) return { ...route, text: "No handoff", finishReason: "stop" };
    if (requests.length === 2) {
      linked = await loadPlan(sessionId);
      return call("other-work", "fs.read", { path: "package.json", limit: 1 });
    }
    if (requests.length === 3) {
      await writeFile(join(h.dir, "finish"), "");
      await h.terminal;
      return call("next", "fs.read", { path: "tsconfig.json", limit: 1 });
    }
    if (requests.length === 4) return call("inspect", "shell.tail", { id: jobId, bytes: 256 });
    if (requests.length === 5) return call("read", "job.read", { jobId, summary });
    if (requests.length === 6) return call("finish", "task.update", { taskId: "t1", state: "done", note: summary });
    return { ...route, text: summary, finishReason: "stop" };
  });
  const result = await h.session.submit("Run the fixture, read the package and tsconfig, and report its result.");
  const [first, second, third, fourth, fifth] = requests;
  const receipt = second?.messages.find(message => message.toolCallId === "foreground")?.content;
  expect(h.offers, receipt).toHaveLength(1);
  const jobId = h.offers[0]!;
  expect(receipt).toContain(launchFollowUp(jobId, true));
  expect(receipt).toContain(`shell.stop {"id":"${jobId}"}`);
  expect(receipt?.includes("did not finish within 1000 ms")).toBe(!manual);
  expect(second?.tools).toEqual(first?.tools);
  expect(second?.thinking).toEqual(first?.thinking);
  expect(second?.messages.slice(0, first!.messages.length)).toEqual(first!.messages);
  expect(linked?.tasks).toMatchObject([{ id: "t1", state: "in_progress" }, { jobId, parentTaskId: "t1", responderOwned: true, state: "in_progress" }]);
  expect(third?.messages.find(message => message.toolCallId === "other-work")?.ok).toBe(true);
  const inbox = fourth?.messages.filter(message => message.content.startsWith(RESPONDER_CONTEXT_PREFIX));
  expect(inbox?.filter(message => message.content.includes(`job=${jobId} status=exited exit=0`))).toHaveLength(1);
  expect(fifth?.messages.find(message => message.toolCallId === "inspect")?.content).toContain("fixture-final");
  expect(requests[5]?.messages.find(message => message.toolCallId === "read")?.ok).toBe(true);
  expect(jobManager.getPendingNotifications(sessionId)).toEqual([]);
  expect((await loadPlan(sessionId))?.tasks.find(task => task.responderOwned)?.state).toBe("done");
  expect(jobManager.getJob(jobId)?.monitor?.toolName).toBe("shell.exec");
  expect(result).toMatchObject({ status: "completed", finalAnswer: summary });
}, 20000);
