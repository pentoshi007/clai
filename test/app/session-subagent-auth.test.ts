import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConfirmationPort } from "../../src/app/ports/confirm-port.js";
import type { SubagentToolAuthorizer } from "../../src/agent/subagents/types.js";
import { getConfig, updateConfig } from "../../src/store/config.js";
import type { ToolCall } from "../../src/types.js";

const captured: SubagentToolAuthorizer[] = [];

vi.mock("../../src/agent/subagents/manager.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/agent/subagents/manager.js")>();
  class CapturingSubagentManager extends actual.SubagentManager {
    constructor(parentSessionId: string, options: ConstructorParameters<typeof actual.SubagentManager>[1] = {}) {
      super(parentSessionId, options);
      if (options.authorize) captured.push(options.authorize);
    }
  }
  return { ...actual, SubagentManager: CapturingSubagentManager };
});

import { SessionController } from "../../src/app/controllers/session-controller.js";
import { createTurnOutcome } from "../../src/agent/turn-outcome.js";

const sessions: SessionController[] = [];
const previousConfig = { permissions: getConfig().permissions, pentestAuthorized: getConfig().pentestAuthorized };

const SCAN: ToolCall = { name: "shell.exec", args: { command: "nmap -sV 203.0.113.7" } };
const SENSITIVE_SCAN: ToolCall = { name: "shell.exec", args: { command: "nmap -oN /etc/out.txt 203.0.113.7" } };

function makeSession(confirm?: ConfirmationPort): SubagentToolAuthorizer {
  captured.length = 0;
  const session = new SessionController({
    sessionId: `subagent-auth-${sessions.length}`,
    provider: "openai",
    model: "test-model",
    noHistory: true,
    emit: () => undefined,
    confirm,
    agent: {
      async runTurn() {
        return createTurnOutcome({ status: "succeeded", answer: "done", steps: 0, remainingCriteria: [] });
      },
    },
    persistence: {
      async saveSession() {},
      async loadPlan() { return undefined; },
      async savePlan() {},
      async deletePlan() {},
    },
  });
  sessions.push(session);
  const authorize = captured[0];
  if (!authorize) throw new Error("expected SubagentManager authorize callback");
  return authorize;
}

afterEach(() => {
  for (const session of sessions.splice(0)) session.dispose();
  updateConfig(previousConfig);
});

describe("SessionController subagent pentest authorization", () => {
  it("allows safe network scanner calls without a confirm port in full-access and allow-all modes", async () => {
    for (const permissions of ["full-access", "allow-all"] as const) {
      updateConfig({ permissions, pentestAuthorized: false });
      const authorize = makeSession(undefined);
      await expect(authorize(SCAN, { level: "safe", reason: "Read-only network/security command" })).resolves.toBe(true);
    }
    updateConfig({ permissions: "default", pentestAuthorized: false });
    const authorize = makeSession(undefined);
    await expect(authorize(SCAN, { level: "safe", reason: "Read-only network/security command" })).resolves.toBe(false);
  });

  it("prompts confirmPentest once in default mode and unlocks subsequent safe scanner calls", async () => {
    updateConfig({ permissions: "default", pentestAuthorized: false });
    const confirmPentest = vi.fn(async () => true);
    const confirmTool = vi.fn(async () => true);
    const authorize = makeSession({ confirmPentest, confirmTool });
    await expect(authorize(SCAN, { level: "safe", reason: "Read-only network/security command" })).resolves.toBe(true);
    await expect(authorize(SCAN, { level: "safe", reason: "Read-only network/security command" })).resolves.toBe(true);
    expect(confirmPentest).toHaveBeenCalledTimes(1);
    expect(confirmTool).not.toHaveBeenCalled();
    await expect(authorize(SENSITIVE_SCAN, { level: "confirm", reason: "Sensitive output path" })).resolves.toBe(true);
    expect(confirmPentest).toHaveBeenCalledTimes(1);
    expect(confirmTool).toHaveBeenCalledTimes(1);
  });

  it("denies scanner calls when confirmPentest is declined", async () => {
    updateConfig({ permissions: "default", pentestAuthorized: false });
    const confirmPentest = vi.fn(async () => false);
    const confirmTool = vi.fn(async () => true);
    const authorize = makeSession({ confirmPentest, confirmTool });
    await expect(authorize(SCAN, { level: "safe", reason: "Read-only network/security command" })).resolves.toBe(false);
    expect(confirmPentest).toHaveBeenCalledTimes(1);
    expect(confirmTool).not.toHaveBeenCalled();
  });
});
