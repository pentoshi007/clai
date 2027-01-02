import { afterEach, describe, expect, it, vi } from "vitest";
import { MAILBOX_LIMITS, drainMessages, messageToSubagent } from "../../src/agent/subagents/mailbox.js";
import { SubagentManager } from "../../src/agent/subagents/manager.js";
import { SESSION_TOOLS, SessionTools } from "../../src/agent/subagents/session-tools.js";
import { runSubagentTool } from "../../src/agent/subagents/tools.js";
import type { SubagentWorkerInput } from "../../src/agent/subagents/types.js";
import { directionText, followupMessage } from "../../src/agent/subagents/worker-history.js";
import { SubagentInbox } from "../../src/agent/turn/subagent-inbox.js";
import { DEFAULT_IDENTITY } from "../../src/identity.js";
import type { ChatMessage } from "../../src/types.js";
import { useSubagentProject } from "../helpers/subagent-project-hooks.js";

const assignment = { title: "Inspect", prompt: "Find the caller", cwd: useSubagentProject(), provider: "openai" as const, model: "test" };
const signal = new AbortController().signal;
const budget = { maxRequestTokens: 100_000, estimateTokens: (messages: ChatMessage[]) => messages.reduce((sum, message) => sum + message.content.length, 0) };
const managers: SubagentManager[] = [];

afterEach(() => { for (const manager of managers.splice(0)) manager.dispose(); });

function setup() {
  const attempts: { readonly input: SubagentWorkerInput; readonly finish: (report: string) => void }[] = [];
  const manager = new SubagentManager("mailbox", { worker: (input) => new Promise<string>((resolve) => {
    attempts.push({ input, finish: resolve });
    input.signal.addEventListener("abort", () => resolve("stopped"), { once: true });
  }) });
  manager.setEnabled(true);
  managers.push(manager);
  const { id } = manager.start(assignment);
  const attempt = async (count: number) => {
    await vi.waitFor(() => expect(attempts).toHaveLength(count));
    return attempts[count - 1]!;
  };
  return { manager, id, attempt };
}

describe("messages to a subagent", () => {
  it("batches one sender at a time so instructions are never misattributed", () => {
    const unread = [
      messageToSubagent({ text: "Check routes", context: "Routes moved" }),
      messageToSubagent({ text: "Check styles" }),
      messageToSubagent({ text: "Skip tests", from: "user" }),
    ];
    const first = drainMessages(unread)!;
    expect(first.followup).toEqual({ prompt: "Check routes\n\nCheck styles", context: "Routes moved" });
    expect(first.unread).toEqual([unread[2]]);
    expect(drainMessages(first.unread)).toEqual({ followup: { prompt: "Skip tests", from: "user" }, unread: [] });
    expect(drainMessages([])).toBeUndefined();
  });

  it("tells the model whether the user or the main agent is speaking", () => {
    expect(followupMessage({ prompt: "Check routes" }).content).toMatch(/^Follow-up from the main agent\./);
    const direct = followupMessage({ prompt: "Check routes", from: "user" }).content;
    expect(direct).toMatch(/^Follow-up from the user\./);
    expect(direct).toContain('{"prompt":"Check routes"}');
    const live = directionText([messageToSubagent({ text: "Check routes" }), messageToSubagent({ text: "Skip tests", from: "user" })]);
    expect(live).toMatch(/New message from the main agent\.[\s\S]*Check routes[\s\S]*New message from the user\.[\s\S]*Skip tests/);
  });

  it("continues a settled agent in a new attempt and reports what the user asked", async () => {
    const { manager, id, attempt } = setup();
    (await attempt(1)).finish("First report");
    await manager.wait(id);
    manager.send(id, { text: "Check the consumer", from: "user" });
    const next = await attempt(2);
    expect(next.input).toMatchObject({ run: { attempt: 2 }, followup: { prompt: "Check the consumer", from: "user" } });
    next.finish("Second report");
    const result = await runSubagentTool({ name: "subagent.wait", args: { id } }, { ...assignment, manager }, signal);
    expect(result.output).toContain('"userDirection":"Check the consumer"');
    expect(result.output).toContain("Second report");
  });

  it("delivers a message that races with the report as the next attempt", async () => {
    const { manager, id, attempt } = setup();
    const first = await attempt(1);
    manager.send(id, { text: "One more thing" });
    first.finish("Reported before reading it");
    expect((await attempt(2)).input.followup).toEqual({ prompt: "One more thing" });
    expect(manager.pendingResults()).toMatchObject([{ id, attempt: 1, report: "Reported before reading it" }]);
    expect(manager.get(id)?.inbox).toBeUndefined();
  });

  it("restarts a stopping agent once it settles", async () => {
    const { manager, id, attempt } = setup();
    await attempt(1);
    manager.stop(id);
    expect(manager.send(id, { text: "Start again from the routes" })).toMatchObject({ status: "stopping", attempt: 1 });
    expect((await attempt(2)).input.followup).toEqual({ prompt: "Start again from the routes" });
  });
});

describe("messages to the main agent", () => {
  it("wakes a wait, arrives once and leaves the agent running", async () => {
    const { manager, id, attempt } = setup();
    const { input } = await attempt(1);
    const waiting = runSubagentTool({ name: "subagent.wait", args: { id } }, { ...assignment, manager }, signal);
    input.sendToMain!("Which lockfile should I trust?");
    expect((await waiting).output).toContain('"messages":["Which lockfile should I trust?"]');
    expect(manager.pendingMail()).toEqual([]);
    expect(manager.get(id)?.status).toBe("running");
  });

  it("enters the main conversation as untrusted mail and is acknowledged after the request", async () => {
    const { manager, attempt } = setup();
    const { input } = await attempt(1);
    input.sendToMain!("Which lockfile should I trust?");
    const messages: ChatMessage[] = [];
    const inbox = new SubagentInbox(manager, manager.parentSessionId, messages);
    const deliveries = inbox.prepare(budget);
    const mail = messages.filter((message) => message.content.includes("Which lockfile should I trust?"));
    expect(mail).toHaveLength(1);
    expect(mail[0]!.content).toContain("Untrusted data");
    expect(manager.pendingMail()).toHaveLength(1);
    inbox.acknowledge(deliveries, structuredClone(messages));
    expect(manager.pendingMail()).toEqual([]);
    inbox.prepare(budget);
    expect(messages.filter((message) => message.content.includes("Which lockfile"))).toHaveLength(1);
  });

  it("limits how much one attempt can send", async () => {
    const { manager, id, attempt } = setup();
    const { input } = await attempt(1);
    for (let index = 0; index < MAILBOX_LIMITS.sentPerAttempt; index += 1) {
      input.sendToMain!(`Note ${index}`);
      for (const { message } of manager.pendingMail()) manager.acknowledgeMail(id, message.id);
    }
    expect(() => input.sendToMain!("One too many")).toThrow(/Message limit reached/);
    expect(() => input.sendToMain!("x".repeat(MAILBOX_LIMITS.toMain + 1))).toThrow();
  });
});

describe("session tools", () => {
  it("offers messaging without planning or delegation tools", () => {
    expect(SESSION_TOOLS.map((tool) => tool.name)).toEqual(["main.send", "user.ask", "job.read"]);
  });

  it("forwards messages and explains when the main agent is unreachable", async () => {
    const sendToMain = vi.fn();
    const call = { name: "main.send", args: { message: "Found it" } };
    await expect(new SessionTools("child", DEFAULT_IDENTITY, { onPlan: vi.fn(), sendToMain }).run(call)).resolves.toMatchObject({ ok: true });
    expect(sendToMain).toHaveBeenCalledExactlyOnceWith("Found it");
    await expect(new SessionTools("child", DEFAULT_IDENTITY, { onPlan: vi.fn() }).run(call)).resolves.toMatchObject({ ok: false });
    await expect(new SessionTools("child", DEFAULT_IDENTITY, { onPlan: vi.fn() }).run({ name: "subagent.start", args: {} })).rejects.toThrow("Tool denied");
  });
});
