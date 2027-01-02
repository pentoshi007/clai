import { afterEach, describe, expect, it, vi } from "vitest";
import { ensurePentestAuthorization, type ConfirmPort } from "../../src/agent/confirm-port.js";
import { createSessionPolicy } from "../../src/agent/session-policy.js";
import { decidePlanModeGate } from "../../src/agent/turn/plan-mode-gate.js";
import type { Identity } from "../../src/identity.js";
import { isPentestToolCall } from "../../src/safety/classifier.js";
import {
  EngagementPolicyEngine,
  actionFromUrl,
  evaluateEngagementAction,
} from "../../src/safety/engagement-policy.js";
import { getConfig, updateConfig } from "../../src/store/config.js";
import type { EngagementScope } from "../../src/store/scope.js";
import type { ToolCall } from "../../src/types.js";

const IDENTITIES = ["developer", "hacker"] as const;

const SCOPE: EngagementScope = {
  name: "gate parity fixture",
  authorizedTargets: ["app.test"],
  excludedTargets: ["admin.app.test"],
  allowedPhases: ["recon", "enumeration"],
  allowedPorts: [443],
  allowedPaths: ["/api"],
  allowedMethods: ["GET"],
  maxRate: 2,
  maxConcurrency: 1,
  expiresAt: "2099-01-01T00:00:00.000Z",
};

const gate = (call: ToolCall, identity: Identity) =>
  decidePlanModeGate({
    call,
    isPlanMode: true,
    planApproved: false,
    scratchDir: "/tmp/scratch",
    mcpSafe: false,
    identity,
  });

const PLAN_CALLS: readonly ToolCall[] = [
  { name: "fs.write", args: { path: "/app/src/a.ts", content: "x" } },
  { name: "shell.exec", args: { command: "echo x > src/a.ts" } },
  { name: "terminal.start", args: { command: "msfconsole -q" } },
  { name: "terminal.start", args: { command: "ssh admin@10.0.0.5" } },
  { name: "terminal.send", args: { id: "t1", kind: "text", text: "cat /etc/hosts" } },
  { name: "shell.exec", args: { command: "ls -la" } },
  { name: "fs.read", args: { path: "/app/src/a.ts" } },
  { name: "web.search", args: { query: "example.com" } },
];

function fakeConfirmPort(confirmPentest: (call: ToolCall) => Promise<boolean>): ConfirmPort {
  return { confirmPentest } as unknown as ConfirmPort;
}

describe("identity does not bypass safety gates", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    updateConfig({ defaultIdentity: "developer", permissions: undefined, pentestAuthorized: false });
  });

  it("plan mode blocks and allows the same calls under both identities", () => {
    for (const call of PLAN_CALLS) {
      const developer = gate(call, "developer");
      const hacker = gate(call, "hacker");
      expect(developer.blocked, call.name).toBe(hacker.blocked);
    }
    expect(gate({ name: "fs.write", args: { path: "/app/src/a.ts", content: "x" } }, "hacker").blocked).toBe(true);
    expect(gate({ name: "shell.exec", args: { command: "echo x > src/a.ts" } }, "hacker").blocked).toBe(true);
    expect(gate({ name: "terminal.start", args: { command: "msfconsole -q" } }, "hacker").blocked).toBe(true);
    expect(gate({ name: "terminal.send", args: { id: "t1", kind: "text", text: "cat /etc/hosts" } }, "hacker").blocked).toBe(false);
    expect(gate({ name: "shell.exec", args: { command: "ls -la" } }, "hacker").blocked).toBe(false);
    expect(gate({ name: "fs.read", args: { path: "/app/src/a.ts" } }, "hacker").blocked).toBe(false);
  });

  it("plan mode keeps its identity wording while blocking identically", () => {
    const write = gate({ name: "fs.write", args: { path: "/app/src/a.ts", content: "x" } }, "hacker");
    const shell = gate({ name: "shell.exec", args: { command: "echo x > src/a.ts" } }, "hacker");
    expect(write).toMatchObject({ blocked: true });
    expect(shell).toMatchObject({ blocked: true });
    if (!write.blocked || !shell.blocked) return;
    expect(write.reason).toContain("plan mode");
    expect(shell.reason).toContain("plan mode");
    expect(shell.reason).toContain("blocked until the plan is accepted");
  });

  it("plan approval and scratch-only writes unlock both identities", () => {
    const write: ToolCall = { name: "fs.write", args: { path: "/app/src/a.ts", content: "x" } };
    for (const identity of IDENTITIES) {
      expect(
        decidePlanModeGate({
          call: write,
          isPlanMode: true,
          planApproved: true,
          scratchDir: "/tmp/scratch",
          mcpSafe: false,
          identity,
        }).blocked,
      ).toBe(false);
      expect(gate({ name: "fs.write", args: { path: "/tmp/scratch/notes.md" } }, identity).blocked).toBe(false);
    }
  });

  it("pentest authorization is required for the same calls regardless of identity", async () => {
    const scan: ToolCall = { name: "shell.exec", args: { command: "nmap -sV 10.0.0.5" } };
    const readOnly: ToolCall = { name: "shell.exec", args: { command: "ls -la" } };
    expect(isPentestToolCall(scan)).toBe(true);
    expect(isPentestToolCall(readOnly)).toBe(false);

    for (const identity of IDENTITIES) {
      updateConfig({ defaultIdentity: identity, permissions: "default", pentestAuthorized: false });
      const session = createSessionPolicy(`sess-${identity}`, identity);
      const confirmPentest = vi.fn(async () => false);
      await expect(
        ensurePentestAuthorization(scan, false, session, fakeConfirmPort(confirmPentest)),
      ).resolves.toBe(false);
      expect(confirmPentest).toHaveBeenCalledTimes(1);
      expect(session.pentestAuthorized.value).toBe(false);
      expect(getConfig().defaultIdentity).toBe(identity);
    }
  });

  it("explicit confirmation unlocks the pentest gate in hacker identity too", async () => {
    const scan: ToolCall = { name: "shell.exec", args: { command: "nmap -sV 10.0.0.5" } };
    updateConfig({ defaultIdentity: "hacker", permissions: "default", pentestAuthorized: false });
    const session = createSessionPolicy("sess-hacker", "hacker");
    const confirmPentest = vi.fn(async () => true);
    await expect(
      ensurePentestAuthorization(scan, false, session, fakeConfirmPort(confirmPentest)),
    ).resolves.toBe(true);
    expect(confirmPentest).toHaveBeenCalledTimes(1);
    expect(session.pentestAuthorized.value).toBe(true);
  });

  it("engagement scope blocks excluded and out-of-scope targets identically", () => {
    const decisions = (identity: Identity) => {
      updateConfig({ defaultIdentity: identity });
      const engine = new EngagementPolicyEngine(() => Date.parse("2026-01-01T00:00:00Z"));
      const allowed = engine.acquire(SCOPE, actionFromUrl({ url: "https://app.test/api/users", method: "GET" }));
      const excluded = engine.acquire(SCOPE, actionFromUrl({ url: "https://admin.app.test/api" }));
      const outside = engine.acquire(SCOPE, actionFromUrl({ url: "https://evil.test/api" }));
      const wrongMethod = engine.acquire(SCOPE, actionFromUrl({ url: "https://app.test/api", method: "POST" }));
      const wrongPath = engine.acquire(SCOPE, actionFromUrl({ url: "https://app.test/private" }));
      const results = [allowed, excluded, outside, wrongMethod, wrongPath].map((lease) => {
        lease.release();
        return lease.decision;
      });
      return results;
    };

    const developer = decisions("developer");
    const hacker = decisions("hacker");
    expect(hacker).toEqual(developer);
    expect(developer.map((decision) => decision.allowed)).toEqual([true, false, false, false, false]);
    expect(evaluateEngagementAction(SCOPE, actionFromUrl({ url: "https://admin.app.test/api" })).reason).toMatch(
      /excluded|not authorized/,
    );
  });
});
