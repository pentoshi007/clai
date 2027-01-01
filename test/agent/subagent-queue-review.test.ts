import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SubagentManager } from "../../src/agent/subagents/manager.js";
import type { TargetScopeClaim } from "../../src/agent/subagents/hacker-types.js";
import type { SubagentWorkerInput } from "../../src/agent/subagents/types.js";

const REPORT = [
  "Status: complete", "## Summary", "Finished testing.", "## Findings", "No findings",
  "## Coverage", "All assigned surfaces tested", "## Files", "shard notes", "## Debrief",
  "FALSIFIED_CLAIMS:", "OBSERVED_DELTAS:", "ADJACENT_PIVOTS:", "SPINOFF_SURFACES:", "CREATED_FILES:",
].join("\n");

const scope: TargetScopeClaim = {
  surfaceIds: ["S-001"], hosts: ["api.example.test"], routePrefixes: ["/v1"], vulnFamilies: ["idor"],
  accountIds: [], leaseMode: "read_only", requiresBrowser: false, requiresOtpMail: false,
};

const managers: SubagentManager[] = [];
const dirs: string[] = [];
const tick = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };

function setup() {
  const targetDir = mkdtempSync(join(tmpdir(), "clai-queue-"));
  dirs.push(targetDir);
  const work: { input: SubagentWorkerInput; resolve: (report: string) => void }[] = [];
  const manager = new SubagentManager(`queue-parent-${dirs.length}`, {
    worker: (input) => new Promise<string>((resolve) => { work.push({ input, resolve }); }),
  });
  managers.push(manager);
  manager.setEnabled(true);
  manager.reconcileHackerCapacity(true);
  const assignment = { title: "Tester", prompt: "Test the scope", cwd: targetDir, provider: "openai" as const, model: "test" };
  return { manager, work, targetDir, assignment };
}

afterEach(async () => {
  for (const manager of managers.splice(0)) manager.dispose();
  await tick();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("queued subagent follow-ups", () => {
  it("keeps an unread hacker report pending when a late message queues the next attempt", async () => {
    const { manager, work, targetDir, assignment } = setup();
    const { id } = manager.start({ ...assignment, role: "hacker_tester", targetDir, targetScope: scope });
    await tick();
    manager.send(id, { text: "Also check pagination" });
    work[0]!.resolve(REPORT);
    await tick();
    expect(work).toHaveLength(2);
    expect(manager.get(id, 1)).toMatchObject({ report: REPORT, resultAcknowledged: false });
    expect(manager.pendingResults().map((run) => `${run.id}:${run.attempt}`)).toContain(`${id}:1`);
  });

  it("drops the queued markers from an unread result once its next attempt starts", async () => {
    const { manager, work, assignment } = setup();
    const first = manager.start({ ...assignment, prompt: "First part" });
    manager.start({ ...assignment, prompt: "Second part" });
    await tick();
    manager.setCapacity(1);
    work[0]!.resolve("First report");
    await manager.wait(first.id);
    manager.send(first.id, { text: "One more thing" });
    work[1]!.resolve("Second report");
    await tick();
    expect(work).toHaveLength(3);
    const unread = manager.pendingResults().find((run) => run.id === first.id);
    expect(unread).toMatchObject({ attempt: 1, report: "First report" });
    expect(unread?.queuedAt).toBeUndefined();
    expect(unread?.inbox).toBeUndefined();
  });

  it("keeps an untargeted wait blocked while the only unread result has a queued follow-up", async () => {
    const { manager, work, assignment } = setup();
    const first = manager.start({ ...assignment, prompt: "First part" });
    manager.start({ ...assignment, prompt: "Second part" });
    await tick();
    manager.setCapacity(1);
    work[0]!.resolve("First report");
    await manager.wait(first.id);
    manager.send(first.id, { text: "One more thing" });
    let woke = false;
    const waiting = manager.waitAny().then((run) => { woke = true; return run; });
    await tick();
    expect(woke).toBe(false);
    work[1]!.resolve("Second report");
    await tick();
    expect((await waiting)?.queuedAt).toBeUndefined();
  });
});
