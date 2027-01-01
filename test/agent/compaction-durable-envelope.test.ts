import { describe, expect, it, vi } from "vitest";
import {
  WorkLedger,
  buildDurableEnvelope,
} from "../../src/agent/durable-envelope.js";
import type { OutcomeEnvelope } from "../../src/agent/outcomes.js";
import type { SessionPlan } from "../../src/store/plan.js";
import { createCompactionDurableEnvelopeBuilder, collectManagerOrchestrationState } from "../../src/agent/turn/compaction-durable-envelope.js";
import { SubagentManager } from "../../src/agent/subagents/manager.js";
import type { SubagentRun } from "../../src/agent/subagents/types.js";

const stagingKey = ["7f3a9c2e", "41b8d6f0"].join("");

const outcome: OutcomeEnvelope = {
  schemaVersion: 1,
  outcome: {
    schemaVersion: 1,
    id: "outcome-1",
    sessionId: "session-1",
    userIntent: "finish the refactor",
    kind: "build",
    criteria: [],
    assumptions: [],
    constraints: [],
    status: "active",
    revision: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
  evidence: [],
  failedHypotheses: [],
};

const plan: SessionPlan = {
  sessionId: "session-1",
  goal: "finish the refactor",
  detail: "preserve behavior",
  tasks: [],
  status: "active",
  kind: "build",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  meta: {
    projectRoot: "/workspace/from-plan",
    packageManager: "pnpm",
  },
};

describe("compaction durable envelope builder", () => {
  it("preserves plan fallback, responder IDs, projected job state, and lookup order", async () => {
    const detectPackageManager = vi.fn(() => "npm");
    const lookupOrder: string[] = [];
    const buildEnvelope = createCompactionDurableEnvelopeBuilder({
      messages: [
        {
          role: "system",
          content:
            "RESPONDER RESULT LEDGER (authoritative consumed results)\nnotification=notice-read\nnotification=notice-read",
        },
      ],
      outcome,
      ledger: new WorkLedger(),
      loadPlan: async () => plan,
      getProjectRoot: () => undefined,
      detectPackageManager,
      getPendingNotifications: () => {
        lookupOrder.push("unread");
        return [{ id: "notice-unread", jobId: "job-unread" }];
      },
      getRunningJobs: () => {
        lookupOrder.push("running");
        return [
          {
            id: "job-live",
            status: "running",
            command: "npm test",
            commandDisplay: "test suite",
            taskId: "task-1",
            stdoutArtifact: "/artifacts/live.log",
          },
        ];
      },
      getRecentJobs: () => {
        lookupOrder.push("recent");
        return [
          {
            id: "job-live",
            status: "running",
            command: "npm test",
            commandDisplay: "test suite",
          },
          {
            id: "job-done",
            status: "completed",
            command: "npm run build",
            commandDisplay: "",
            stdoutArtifact: "/artifacts/build.log",
          },
        ];
      },
      getSubagents: () => [],
    });

    await expect(buildEnvelope()).resolves.toBe(
      buildDurableEnvelope({
        plan,
        outcome,
        ledger: new WorkLedger(),
        projectRoot: "/workspace/from-plan",
        packageManager: "pnpm",
        responder: {
          unread: ["notice-unread"],
          consumed: ["notice-read"],
          unreadJobs: ["job-unread"],
          consumedJobs: [],
        },
        liveJobs: [
          {
            id: "job-live",
            status: "running",
            command: "test suite",
            taskId: "task-1",
            artifact: "/artifacts/live.log",
          },
        ],
        finishedJobs: [
          {
            id: "job-done",
            status: "completed",
            command: "npm run build",
            artifact: "/artifacts/build.log",
          },
        ],
      }),
    );
    expect(detectPackageManager).not.toHaveBeenCalled();
    expect(lookupOrder).toEqual(["unread", "running", "recent"]);
  });

  it("carries subagents, jobs, delegated tasks and user credentials, summarising results already read", async () => {
    const run = (overrides: Partial<SubagentRun>): SubagentRun => ({
      title: "Audit",
      prompt: "audit",
      cwd: "/workspace",
      provider: "openai",
      model: "gpt-test",
      id: "sa-0",
      parentSessionId: "session-1",
      attempt: 1,
      status: "completed",
      createdAt: 0,
      updatedAt: 0,
      events: [],
      ...overrides,
    });
    const delegatedPlan: SessionPlan = {
      ...plan,
      tasks: [
        {
          id: "t4",
          title: "Scan staging host",
          state: "in_progress",
          responderOwned: true,
          parentTaskId: "t2",
          jobId: "job-scan",
        },
      ],
    };
    const buildEnvelope = createCompactionDurableEnvelopeBuilder({
      messages: [
        { role: "user", content: `staging API key: ${stagingKey}\nusername: qa-bot` },
        {
          role: "system",
          content:
            "RESPONDER RESULT LEDGER (authoritative consumed results)\n- notification=notice-1 job=job-scan status=completed consumed=true",
        },
      ],
      outcome,
      ledger: new WorkLedger(),
      loadPlan: async () => delegatedPlan,
      getProjectRoot: () => "/workspace",
      detectPackageManager: () => "npm",
      getPendingNotifications: () => [],
      getRunningJobs: () => [
        {
          id: "job-dev",
          status: "running",
          command: "npm run dev",
          commandDisplay: "npm run dev",
          name: "Dev server",
        },
      ],
      getRecentJobs: () => [
        {
          id: "job-scan",
          status: "completed",
          command: "nmap -sV staging",
          commandDisplay: "nmap -sV staging",
          exitCode: 0,
          responder: true,
          taskId: "t4",
        },
      ],
      getSubagents: () => [
        run({
          id: "sa-1",
          title: "Map the auth flow",
          report: "## Findings\n- Login issues a JWT at /api/login\n- Refresh is cookie based",
          resultAcknowledged: true,
        }),
        run({ id: "sa-2", title: "Inventory routes", report: "## Findings\n- 14 routes", resultAcknowledged: false }),
        run({ id: "sa-3", title: "Fuzz uploads", status: "running" }),
      ],
    });

    const envelope = (await buildEnvelope()) ?? "";

    expect(envelope).toContain("[sa-1] Map the auth flow (completed, attempt 1, result read) — Login issues a JWT at /api/login Refresh is cookie based");
    expect(envelope).toContain("[sa-2] Inventory routes (completed, attempt 1, result pending delivery)");
    expect(envelope).not.toContain("14 routes");
    expect(envelope).toContain("[sa-3] Fuzz uploads (running, attempt 1)");
    expect(envelope).toContain('[job-dev] "Dev server" running — npm run dev');
    expect(envelope).toContain("[job-scan] completed exit=0 responder task=t4 — nmap -sV staging");
    expect(envelope).toContain("[t4] Scan staging host (in_progress) parent=t2 job=job-scan completed exit=0, result read");
    expect(envelope).toContain("Consumed responder results (never re-read): notice-1");
    expect(envelope).toContain(`- staging API key: ${stagingKey}`);
    expect(envelope).toContain("- username: qa-bot");
  });

  it("propagates plan-load failure before building the envelope", async () => {
    const detectPackageManager = vi.fn(() => "npm");
    const buildEnvelope = createCompactionDurableEnvelopeBuilder({
      messages: [],
      outcome,
      ledger: new WorkLedger(),
      loadPlan: async () => {
        throw new Error("store unavailable");
      },
      getProjectRoot: () => "/workspace/active",
      detectPackageManager,
      getPendingNotifications: () => [],
      getRunningJobs: () => [],
      getRecentJobs: () => [],
      getSubagents: () => [],
    });

    await expect(buildEnvelope()).rejects.toThrow("store unavailable");
    expect(detectPackageManager).not.toHaveBeenCalled();
  });
});

describe("subagent failures after compaction", () => {
  it("keeps why a child failed when it left no report", async () => {
    const failed: SubagentRun = {
      id: "sa-9", parentSessionId: "parent", title: "Probe config", prompt: "Probe", cwd: "/tmp", provider: "openai", model: "test",
      attempt: 1, status: "error", createdAt: 1, updatedAt: 2, events: [], error: "provider rejected the request: invalid tool schema",
    };
    const envelope = await createCompactionDurableEnvelopeBuilder({
      messages: [], loadPlan: async () => undefined, getProjectRoot: () => undefined, detectPackageManager: () => "npm",
      getPendingNotifications: () => [], getRunningJobs: () => [], getRecentJobs: () => [], getSubagents: () => [failed],
    })();
    expect(envelope).toContain("[sa-9] Probe config (error, attempt 1, no usable result) — provider rejected the request: invalid tool schema");
  });
});

describe("subagent inventory in the envelope", () => {
  it("keeps older children that still need attention when the list is capped", async () => {
    const child = (id: string, status: SubagentRun["status"], resultAcknowledged: boolean): SubagentRun => ({
      id, parentSessionId: "parent", title: id, prompt: "Probe", cwd: "/tmp", provider: "openai", model: "test",
      attempt: 1, status, createdAt: 1, updatedAt: 2, events: [], resultAcknowledged,
    });
    const finished = Array.from({ length: 24 }, (_, index) => child(`done-${index}`, "completed", true));
    const envelope = await createCompactionDurableEnvelopeBuilder({
      messages: [], loadPlan: async () => undefined, getProjectRoot: () => undefined, detectPackageManager: () => "npm",
      getPendingNotifications: () => [], getRunningJobs: () => [], getRecentJobs: () => [],
      getSubagents: () => [child("still-running", "running", false), ...finished],
    })();
    expect(envelope).toContain("[still-running] still-running (running, attempt 1)");
  });

  it("retains hacker role, assigned targetScope, and debrief files while keeping unread reports withheld", async () => {
    const readRun: SubagentRun = {
      id: "hk-1", parentSessionId: "parent", title: "Test downloads", prompt: "Audit downloads", cwd: "/tmp",
      provider: "openai", model: "test", attempt: 1, status: "completed", createdAt: 1, updatedAt: 2, events: [],
      role: "hacker_tester", resultAcknowledged: true,
      targetScope: { surfaceIds: ["S-04"], hosts: ["example.test"], routePrefixes: ["/downloads"], vulnFamilies: ["idor"], accountIds: [], leaseMode: "read_only", requiresBrowser: false, requiresOtpMail: false },
      report: "Status: complete\n## Findings\n- Confirmed path traversal on /downloads",
      debrief: { falsifiedClaims: [], observedDeltas: [], adjacentPivots: [], spinoffSurfaces: ["S-09"], createdFiles: ["evidence/dl.txt"], excludedEntries: 0 },
    };
    const envelope = (await createCompactionDurableEnvelopeBuilder({
      messages: [], loadPlan: async () => undefined, getProjectRoot: () => undefined, detectPackageManager: () => "npm",
      getPendingNotifications: () => [], getRunningJobs: () => [], getRecentJobs: () => [], getSubagents: () => [readRun],
    })()) ?? "";
    expect(envelope).toContain("[hk-1] Test downloads (completed, hacker_tester, attempt 1, result read)");
    expect(envelope).toContain("Confirmed path traversal on /downloads");
    expect(envelope).toContain("files: evidence/dl.txt");
    expect(envelope).toContain("spinoffs: S-09");
    expect(envelope).toContain("work: surfaces=[S-04] hosts=[example.test] routes=[/downloads] families=[idor]");
  });

  it("omits orchestration header for standalone sessions and preserves review, queue, mail, scope and summary state in orchestration mode", async () => {
    const soloManager = new SubagentManager("solo-session");
    try {
      expect(collectManagerOrchestrationState(soloManager, false)).toBeUndefined();
    } finally {
      soloManager.dispose();
    }
    const implRun: SubagentRun = {
      id: "impl-1", parentSessionId: "parent", title: "Refactor parser", prompt: "Update parser module", cwd: "/tmp",
      provider: "openai", model: "test", attempt: 2, status: "running", mode: "implement", scope: ["src/parser.ts"],
      createdAt: 1, updatedAt: 2, events: [],
      inbox: [{ id: "m1", from: "main", text: "Keep API stable", timestamp: 3 }],
      queuedAt: 3,
      outbox: [{ id: "o1", from: "subagent", text: "Need fixture choice", priority: "urgent", timestamp: 4 }],
      compaction: { attempt: 2, beforeTokens: 9000, afterTokens: 2000, summary: "private summary", duringTurn: true },
    };
    const roleRun: SubagentRun = {
      id: "hk-2", parentSessionId: "parent", title: "Review auth", prompt: "Audit auth", cwd: "/tmp",
      provider: "openai", model: "test", attempt: 1, status: "completed", role: "hacker_tester",
      reviewState: "in_review", resultAcknowledged: false, report: "## Findings\n- Unread secret finding",
      createdAt: 1, updatedAt: 2, events: [],
    };
    const envelope = (await createCompactionDurableEnvelopeBuilder({
      messages: [], loadPlan: async () => undefined, getProjectRoot: () => undefined, detectPackageManager: () => "npm",
      getPendingNotifications: () => [], getRunningJobs: () => [], getRecentJobs: () => [],
      getSubagents: () => [roleRun, implRun],
      getOrchestration: () => ({
        enabled: true, hackerActive: true, capacity: 6, live: 1, freeSlots: 5, queuedFollowups: 1, unreadMail: 1,
        phase: "testing", activeReviewKey: "hk-2:1", queuedReviews: 1,
        pendingPartitions: 2, assignedPartitions: 1, donePartitions: 3, blockedPartitions: 1, leases: 1,
        reviewedFindings: 2, unvalidatedFindings: 1, staleReports: 0, capabilities: 1, deadEnds: 1,
        coverageEpoch: 2, reconRevisions: 1, reviewerRounds: 1, targetDir: "/tmp/target",
      }),
    })()) ?? "";
    expect(envelope).toContain("Orchestration: ON (limit=6, live=1, free=5, queued_followups=1, unread_mail=1, hacker, phase=testing, active_review=hk-2:1, queued_reviews=1, partitions=2p/1a/3d/1b, leases=1, findings=2, unvalidated=1, capabilities=1, dead_ends=1, epoch=2, recon_rev=1, review_rounds=1, target=/tmp/target)");
    expect(envelope).toContain("[impl-1] Refactor parser (running, attempt 2, queued=1, mail=1 (1 urgent), compacted)");
    expect(envelope).toContain("work: scope=[src/parser.ts] Update parser module");
    expect(envelope).toContain("[hk-2] Review auth (completed, hacker_tester, attempt 1, review=in_review, result pending delivery)");
    expect(envelope).not.toContain("Unread secret finding");
    expect(envelope).not.toContain("private summary");
  });

  it("prioritizes active, in-review and paused children above queued/unread children when capped at 20", async () => {
    const child = (id: string, overrides: Partial<SubagentRun>): SubagentRun => ({
      id, parentSessionId: "parent", title: id, prompt: "Probe", cwd: "/tmp", provider: "openai", model: "test",
      attempt: 1, status: "completed", createdAt: 1, updatedAt: 2, events: [], ...overrides,
    });
    const attention = Array.from({ length: 22 }, (_, index) => child(`unread-${index}`, { resultAcknowledged: false, report: "pending" }));
    const inReview = child("active-review", { role: "hacker_tester", reviewState: "in_review", resultAcknowledged: false });
    const paused = child("paused-one", { status: "paused", resultAcknowledged: false });
    const envelope = (await createCompactionDurableEnvelopeBuilder({
      messages: [], loadPlan: async () => undefined, getProjectRoot: () => undefined, detectPackageManager: () => "npm",
      getPendingNotifications: () => [], getRunningJobs: () => [], getRecentJobs: () => [],
      getSubagents: () => [inReview, paused, ...attention],
    })()) ?? "";
    expect(envelope).toContain("[active-review]");
    expect(envelope).toContain("[paused-one]");
  });
});
