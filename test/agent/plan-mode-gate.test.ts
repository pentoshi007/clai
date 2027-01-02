import { describe, expect, it } from "vitest";
import type { ToolCall } from "../../src/types.js";
import {
  decidePlanModeGate,
  PLAN_MODE_BLOCK_SUFFIX,
  PLAN_MODE_SHELL_BLOCK_REASON,
} from "../../src/agent/turn/plan-mode-gate.js";

const gate = (call: ToolCall, overrides: Record<string, unknown> = {}) =>
  decidePlanModeGate({
    call,
    isPlanMode: true,
    planApproved: false,
    scratchDir: "/tmp/scratch",
    mcpSafe: false,
    ...overrides,
  });

describe("plan mode gate", () => {
  it("allows everything outside plan mode", () => {
    expect(
      gate({ name: "fs.write", args: { path: "/app/a.ts" } }, { isPlanMode: false }),
    ).toEqual({ blocked: false });
  });

  it("allows everything once the plan is approved", () => {
    expect(
      gate({ name: "fs.write", args: { path: "/app/a.ts" } }, { planApproved: true }),
    ).toEqual({ blocked: false });
  });

  it("blocks project writes while a draft awaits approval", () => {
    const call: ToolCall = { name: "fs.write", args: { path: "/app/a.ts" } };
    const decision = gate(call);
    expect(decision.blocked).toBe(true);
    if (!decision.blocked) return;
    expect(decision.reason).toContain("plan mode — fs.write is blocked (gather-only)");
    expect(decision.reason).toContain("do not write project files or run mutating commands");
    expect(gate(call, { identity: "hacker" })).toEqual({
      blocked: true,
      reason: `plan mode — fs.write ${PLAN_MODE_BLOCK_SUFFIX}`,
    });
  });

  it("allows read-only shell and explains blocked shell writes", () => {
    expect(gate({ name: "shell.exec", args: { command: "node -v; npm view vite version 2>/dev/null" } })).toEqual({
      blocked: false,
    });
    const shellWrite: ToolCall = { name: "shell.exec", args: { command: "echo x > src/a.ts" } };
    const developerDecision = gate(shellWrite);
    expect(developerDecision.blocked).toBe(true);
    if (developerDecision.blocked) {
      expect(developerDecision.reason).toContain("mutates state");
      expect(developerDecision.reason).toContain("Read-only shell commands stay available");
    }
    expect(gate(shellWrite, { identity: "hacker" })).toEqual({
      blocked: true,
      reason: PLAN_MODE_SHELL_BLOCK_REASON,
    });
    expect(PLAN_MODE_SHELL_BLOCK_REASON).toContain("Read-only shell commands stay available");
  });

  it("allows a scratch-only write", () => {
    expect(
      gate({ name: "fs.write", args: { path: "/tmp/scratch/notes.md" } }),
    ).toEqual({ blocked: false });
  });

  it("allows read-only recon tools", () => {
    expect(gate({ name: "fs.read", args: { path: "/app/a.ts" } })).toEqual({
      blocked: false,
    });
    expect(gate({ name: "web.search", args: { query: "example.com" } })).toEqual({
      blocked: false,
    });
  });

  it("allows an mcp tool the runtime classifies as safe", () => {
    expect(
      gate({ name: "mcp.docs.search", args: {} }, { mcpSafe: true }),
    ).toEqual({ blocked: false });
  });

  it("classifies terminal input with the read-only shell allowlist in both identities", () => {
    const send = (args: Record<string, unknown>): ToolCall => ({ name: "terminal.send", args: { id: "t1", ...args } });
    for (const identity of ["developer", "hacker"] as const) {
      const allowed: ToolCall[] = [
        { name: "terminal.start", args: { command: "ssh admin@10.0.0.5" } },
        send({ kind: "text", text: "ls -la /etc" }),
        send({ kind: "text", text: "" }),
        send({ kind: "control", control: "interrupt" }),
        send({ kind: "secret", credentialId: "c1" }),
        send({ kind: "eof" }),
      ];
      for (const call of allowed) expect(gate(call, { identity }), JSON.stringify(call.args)).toEqual({ blocked: false });
      const blocked: ToolCall[] = [
        send({ kind: "text", text: "echo x > src/a.ts" }),
        send({ kind: "text", text: "msfconsole -q" }),
        { name: "terminal.start", args: { command: "msfconsole -q" } },
        { name: "terminal.start", args: {} },
      ];
      for (const call of blocked) expect(gate(call, { identity }).blocked, JSON.stringify(call.args)).toBe(true);
    }
  });

  it("explains blocked terminal input with the shell wording", () => {
    const call: ToolCall = { name: "terminal.send", args: { id: "t1", kind: "text", text: "npm create vite@latest app" } };
    expect(gate(call, { identity: "hacker" })).toEqual({ blocked: true, reason: PLAN_MODE_SHELL_BLOCK_REASON });
  });

  it("permits read-only shell commands and blocks mutating ones", () => {
    expect(gate({ name: "shell.exec", args: { command: "ls -la" } })).toEqual({
      blocked: false,
    });
    expect(
      gate({
        name: "shell.exec",
        args: { command: "npm create vite@latest app" },
      }).blocked,
    ).toBe(true);
    expect(
      gate({
        name: "shell.exec",
        args: { command: "npx create-next-app app", background: "always" },
      }).blocked,
    ).toBe(true);
  });

  it("blocks a shell call with no command string", () => {
    expect(gate({ name: "shell.exec", args: {} }).blocked).toBe(true);
  });
});
