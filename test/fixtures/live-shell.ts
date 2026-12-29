import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTurnOutcome } from "../../src/agent/turn-outcome.js";
import { createCurrentJobsPort } from "../../src/app/adapters/current-jobs-adapter.js";
import type { RunTurnHandlers } from "../../src/app/ports/agent-port.js";
import { JobManager } from "../../src/tools/jobs.js";
import { shellExec } from "../../src/tools/shell.js";
import { createCompositionRoot } from "../../src/ui-core/bootstrap/composition-root.js";
import { detectCapabilities } from "../../src/ui-core/bootstrap/capabilities.js";

const outcome = createTurnOutcome({ status: "succeeded", answer: "done", steps: 1, remainingCriteria: [] });
const command = `"${process.execPath}" live.cjs`;
const id = "running-command";

async function runShell(manager: JobManager, dir: string, ownerSessionId: string, handlers: RunTurnHandlers, timeoutMs: number) {
  handlers.onEvent({ type: "turn-start", prompt: "run" });
  handlers.onEvent({ type: "tool-call", id, name: "shell.exec", argsDisplay: command });
  handlers.onEvent({ type: "tool-start", id });
  const result = await shellExec({
    command, cwd: dir, noArtifact: true, timeoutMs, signal: handlers.signal,
    offerForeground: manager.offerForegroundShell(command, {
      ownerSessionId, cwd: dir, monitor: { toolName: "shell.exec", toolEventId: id },
      responderLeaseId: manager.getResponderLeaseId(ownerSessionId),
    }),
    onOutput: chunk => handlers.onEvent({ type: "tool-output", id, chunk }),
  });
  handlers.onEvent({ type: "tool-result", id, ok: result.ok, summary: result.output });
  handlers.onEvent({ type: "turn-end", outcome, finalAnswer: "done", steps: 1 });
  return outcome;
}

export async function liveShell(columns: number, rows: number, timeoutMs = 15000) {
  const dir = await mkdtemp(join(tmpdir(), "clai-ui-handoff-"));
  await writeFile(join(dir, "live.cjs"), `
    const fs = require('node:fs');
    let sent = false;
    const timer = setInterval(() => {
      if (!sent && fs.existsSync('print')) { console.log('live-output'); sent = true; }
      if (fs.existsSync('finish')) { console.log('done'); clearInterval(timer); }
    }, 25);
  `);
  const manager = new JobManager(join(dir, "jobs"));
  const jobs = createCurrentJobsPort(manager);
  const deliveries: string[] = [];
  const services = createCompositionRoot({
    noHistory: true, jobs,
    agent: {
      async runTurn(request, handlers) {
        const session = services.session.sessionId;
        if (request.prompt === "run") return runShell(manager, dir, session, handlers, timeoutMs);
        deliveries.push(request.prompt);
        const notification = /^notification=(.+)$/m.exec(request.prompt)?.[1]?.trim();
        if (notification) {
          jobs.markRead(notification, session);
          jobs.markAnalyzed(notification);
          jobs.acknowledge(notification);
        }
        return outcome;
      },
    },
    capabilities: detectCapabilities({ env: {}, stdoutIsTTY: true, stdinIsTTY: true, columns, rows }),
    persistence: { async saveSession() {}, async loadPlan() { return undefined; }, async savePlan() {}, async deletePlan() {} },
  });
  const active = services.session.submit("run");
  const dispose = async () => {
    services.session.abort();
    await active;
    await manager.cancelAll(services.session.sessionId);
    services.dispose();
    await rm(dir, { recursive: true, force: true });
  };
  return { services, active, manager, deliveries, dispose, print: () => writeFile(join(dir, "print"), ""), finish: () => writeFile(join(dir, "finish"), "") };
}
