import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerKnownSecret, resetKnownSecrets } from "../src/security/known-secrets.js";
import * as settings from "../src/store/config/settings.js";
import { ForegroundOutput } from "../src/tools/shell/foreground.js";
import { MAX_STREAM_BYTES } from "../src/tools/jobs/redacted-writer.js";
import { JobManager, type StartJobOptions } from "../src/tools/jobs.js";
import { shellExec, spawnArgv } from "../src/tools/shell.js";
import { launchFollowUp } from "../src/tools/jobs/helpers.js";
import { responderPollingPolicy } from "../src/tools/jobs/polling-policy.js";
import { reconcileScaffoldOutcome } from "../src/agent/turn/scaffold-outcome.js";

const session = "foreground-owner";
const command = `"${process.execPath}" work.cjs`;
const monitor = { toolName: "shell.exec", toolEventId: "call-1" };
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const dispose of cleanups.splice(0)) await dispose();
});

async function fixture(script: string, options: StartJobOptions = {}, timeoutMs = 5000) {
  const dir = await mkdtemp(join(tmpdir(), "clai-handoff-"));
  const jobs = join(dir, "jobs");
  const manager = new JobManager(jobs);
  const lease = manager.activateResponderLease(session);
  const ac = new AbortController();
  await writeFile(join(dir, "work.cjs"), script);
  const offers: (string | undefined)[] = [];
  const notifications: string[] = [];
  const terminal = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const foreground: string[] = [];
  const unsubscribe = manager.subscribe(change => {
    if (change.type === "foreground") offers.push(change.jobId);
    if (change.type === "notification") {
      notifications.push(change.notificationId);
      terminal.resolve();
    }
  });
  const offerForeground = manager.offerForegroundShell(command, {
    cwd: dir, ownerSessionId: session, responderLeaseId: lease, monitor, ...options,
  });
  const args = {
    command, cwd: dir, timeoutMs, offerForeground, noArtifact: true, signal: ac.signal,
    onOutput(text: string) {
      foreground.push(text);
      if (foreground.join("").includes("ready")) ready.resolve();
    },
  };
  cleanups.push(async () => {
    unsubscribe();
    ac.abort();
    await manager.cancelAll(session);
    await rm(dir, { recursive: true, force: true });
  });
  return { args, ac, manager, dir, jobs, lease, offers, notifications, foreground, ready: ready.promise, terminal: terminal.promise };
}

const script = `
const fs = require('node:fs');
fs.appendFileSync('runs', String(process.pid) + '\\n');
console.error('early error');
console.log('ready ' + process.pid);
setTimeout(() => { console.log('done ' + process.pid); console.error('late error'); }, 1400);
`;

describe("live shell handoff", () => {
  it("transfers one process, both streams and completion ownership across cancellation and foreground timeout", async () => {
    const h = await fixture(script, { parentTaskId: "t1", name: "Check output" }, 1200);
    const execution = shellExec(h.args);
    await h.ready;
    const id = h.offers.at(-1)!;
    expect(id).toBeTruthy();
    expect(h.manager.getRunningJobs(session)).toEqual([]);
    expect(h.manager.backgroundShell("other", id)).toBeUndefined();
    const transfer = h.manager.backgroundShell(session, id);
    expect(transfer?.ok).toBe(true);
    expect(h.manager.backgroundShell(session, id)).toBeUndefined();
    h.ac.abort();
    const result = await execution;
    const job = h.manager.getJob(id)!;
    expect(result).toEqual(transfer);
    expect(result.backgroundJob).toMatchObject({ id, status: "running", responder: true, nextOffset: 0 });
    expect(result.output).toContain(launchFollowUp(id, true));
    expect(result.output).toContain(`pid=${job.pid}`);
    expect(job).toMatchObject({ kind: "durable", cwd: h.dir, parentTaskId: "t1", monitor, name: "Check output", wakeOnCompletion: true });
    expect(h.offers).toEqual([id, undefined]);
    const tail = await h.manager.tailJob(id);
    expect(tail.output).toContain(`[${id}] `);
    expect(tail.output).not.toContain("was not dispatched");
    const listing = h.manager.listJobs(session).output;
    expect(listing).toContain(id);
    expect(listing).not.toContain("was not dispatched");
    expect(responderPollingPolicy({ call: { name: "shell.wait", args: { id } }, targetJob: job }).blocked).toBe(true);
    await h.terminal;
    const pid = (await readFile(join(h.dir, "runs"), "utf8")).trim();
    expect(pid).toMatch(/^\d+$/);
    expect(h.foreground.join("")).not.toContain("done");
    expect(await readFile(job.stdoutArtifact, "utf8")).toBe(`$ ${command}\n\nready ${pid}\ndone ${pid}\n`);
    expect(await readFile(job.stderrArtifact, "utf8")).toBe("early error\nlate error\n");
    expect(h.notifications).toHaveLength(1);
    const note = h.manager.claimNextResponderNotification(session, h.lease)!;
    expect(note).toMatchObject({ status: "exited", exitCode: 0, jobId: id, resultRevision: 1, responderLeaseId: h.lease });
    expect(h.manager.markRead(note.id, session)).toBe(true);
    expect(h.manager.claimNextResponderNotification(session, h.lease)).toBeUndefined();
  });

  it("reports nonzero exit once and keeps the terminal result after restoring jobs", async () => {
    const h = await fixture(`console.log('ready'); setTimeout(() => process.exit(23), 400);`);
    const execution = shellExec(h.args);
    await h.ready;
    const id = h.offers[0]!;
    h.manager.backgroundShell(session, id);
    const receipt = await execution;
    const call = { name: "shell.exec", args: { command: "npm create vite@latest empty" } };
    expect(reconcileScaffoldOutcome(call, receipt).result).toBe(receipt);
    await h.terminal;
    const restored = new JobManager(h.jobs);
    expect(restored.getPendingNotifications(session)).toMatchObject([{ jobId: id, status: "failed", exitCode: 23 }]);
    expect(restored.getJob(id)?.pid).toBe(h.manager.getJob(id)?.pid);
  });
});

describe("live shell cancellation and recovery", () => {
  it("keeps all foreground handlers and timeout when registry persistence fails", async () => {
    const h = await fixture(`console.log('ready'); setTimeout(() => console.log('still foreground'), 350);`);
    await writeFile(h.jobs, "not a directory");
    const execution = shellExec(h.args);
    await h.ready;
    expect(h.manager.backgroundShell(session, h.offers[0]!)).toMatchObject({ ok: false });
    expect(h.manager.getRunningJobs()).toEqual([]);
    expect(await execution).toMatchObject({ ok: true, exitCode: 0, output: "ready\nstill foreground" });
    expect(h.offers.at(-1)).toBeUndefined();
    expect(h.notifications).toEqual([]);
  });

  it("withdraws eligibility on cancellation and refuses stale keys", async () => {
    const h = await fixture(script);
    const execution = shellExec(h.args);
    await h.ready;
    h.ac.abort();
    expect(h.manager.backgroundShell(session, h.offers[0]!)).toBeUndefined();
    expect(await execution).toMatchObject({ ok: false, exitCode: 130 });
    expect(h.notifications).toEqual([]);
    expect(h.manager.offerForegroundShell(command, { ownerSessionId: session, monitor: { ...monitor, toolName: "terminal.start" } })).toBeUndefined();
    expect(h.manager.offerForegroundShell(command, { monitor })).toBeUndefined();
  });

  it("uses the same handoff for piped argv execution without recording stdin, and supports explicit stop", async () => {
    const h = await fixture(`console.log('ready'); setInterval(() => {}, 1000);`);
    const execution = spawnArgv({ ...h.args, command: process.execPath, argv: ["work.cjs"], stdinText: "private stdin" });
    await h.ready;
    const id = h.offers[0]!;
    h.manager.backgroundShell(session, id);
    expect((await execution).backgroundJob?.id).toBe(id);
    expect((await h.manager.stopJob(id)).ok).toBe(true);
    await h.terminal;
    expect(h.manager.getRunningJobs(session)).toEqual([]);
    const pending = h.manager.getPendingNotifications(session);
    expect(pending).toMatchObject([{ jobId: id, status: "killed" }]);
    expect(JSON.stringify(pending)).not.toContain("private stdin");
    expect(h.notifications).toHaveLength(1);
  });
});

const untilReleased = `
const timer = setInterval(() => {
  if (!require('node:fs').existsSync('release')) return;
  clearInterval(timer);
  finish();
}, 20);
setTimeout(() => process.exit(10), 10000).unref();
`;

it("targets only the newest live shell and restores the previous offer without relaunching either", async () => {
  const h = await fixture(`console.log('ready'); function finish() {} ${untilReleased}`);
  const first = shellExec(h.args);
  await h.ready;
  const firstId = h.offers[0]!;
  const offerForeground = h.manager.offerForegroundShell(command, {
    ownerSessionId: session, monitor: { ...monitor, toolEventId: "call-2" }, cwd: h.dir,
  });
  const second = shellExec({ ...h.args, offerForeground });
  await vi.waitFor(() => expect(h.offers).toHaveLength(2));
  const secondId = h.offers[1]!;
  expect(h.manager.backgroundShell(session, firstId)).toBeUndefined();
  expect(h.manager.backgroundShell(session, secondId)?.ok).toBe(true);
  expect((await second).backgroundJob?.id).toBe(secondId);
  expect(h.offers).toEqual([firstId, secondId, firstId]);
  expect(h.manager.backgroundShell(session, secondId)).toBeUndefined();
  await writeFile(join(h.dir, "release"), "");
  expect(await first).toMatchObject({ ok: true, exitCode: 0 });
  expect(h.offers.at(-1)).toBeUndefined();
  await h.terminal;
  expect(h.notifications).toHaveLength(1);
  expect(h.manager.backgroundShell(session, firstId)).toBeUndefined();
});

it("retains only the bounded stream history and accounts for overflow", () => {
  const history = new ForegroundOutput();
  history.append(Buffer.alloc(13, 65));
  history.append(Buffer.alloc(MAX_STREAM_BYTES + 5, 66));
  history.append(Buffer.alloc(7));
  expect(history.droppedBytes).toBe(25);
  const pages = [...history.drain()];
  expect(pages.reduce((sum, page) => sum + page.length, 0)).toBe(MAX_STREAM_BYTES);
  expect(pages[0]?.subarray(0, 14).toString()).toBe("A".repeat(13) + "B");
  expect([...history.drain()]).toEqual([]);
});

it("preserves stream order, redaction and incomplete UTF-8 across a busy handoff", async () => {
  const secret = "handoff-example-private-value";
  registerKnownSecret(secret);
  try {
    const h = await fixture(`
      process.stdout.write('record\\n'.repeat(190000));
      process.stderr.write('handoff-example-');
      process.stdout.write(Buffer.concat([Buffer.from('ready '), Buffer.from([240,159])]));
      function finish() {
        process.stdout.write(Buffer.from([140,141,10]));
        process.stderr.write('private-value\\n');
      }
      ${untilReleased}
    `);
    const messages: string[] = [];
    const ready = Promise.withResolvers<void>();
    const execution = shellExec({ ...h.args, onOutput: text => {
      if (text.includes("handoff-example-") || text.includes("ready")) messages.push(text);
      if (messages.length === 2) ready.resolve();
    } });
    await ready.promise;
    const id = h.offers[0]!;
    expect(h.manager.backgroundShell(session, id)?.ok).toBe(true);
    await writeFile(join(h.dir, "release"), "");
    await execution;
    await h.terminal;
    const job = h.manager.getJob(id)!;
    const chunks = await Promise.all(job.artifacts.stdout.chunks.map(path => readFile(path)));
    expect(chunks).toHaveLength(2);
    expect(Buffer.concat(chunks).toString()).toBe(`$ ${command}\n\n${"record\n".repeat(190000)}ready 🌍\n`);
    expect(job.artifacts.stderr.redacted).toBe(true);
    expect(await readFile(job.stderrArtifact, "utf8")).not.toContain(secret);
  } finally {
    resetKnownSecrets();
  }
}, 12000);

it("preserves authorization expiry after the handoff", async () => {
  const authorization = { target: "fixture", expiresAt: new Date(Date.now() + 1700).toISOString() };
  const h = await fixture(`console.log('ready'); function finish() {} ${untilReleased}`, { authorization });
  const execution = shellExec(h.args);
  await h.ready;
  const id = h.offers[0]!;
  expect(h.manager.backgroundShell(session, id)?.ok).toBe(true);
  await execution;
  await h.terminal;
  expect(h.manager.getJob(id)).toMatchObject({ authorization, status: "killed" });
  expect(h.notifications).toHaveLength(1);
}, 12000);

it("rejects a transfer after expiry without stealing the foreground process", async () => {
  const authorization = { target: "fixture", expiresAt: new Date(0).toISOString() };
  const h = await fixture(`console.log('ready'); function finish() {} ${untilReleased}`, { authorization });
  const execution = shellExec(h.args);
  await h.ready;
  expect(h.manager.backgroundShell(session, h.offers[0]!)?.output).toContain("expired");
  expect(h.manager.getRunningJobs(session)).toEqual([]);
  h.ac.abort();
  expect((await execution).exitCode).toBe(130);
});

it.each([false, true])("switches to the durable artifact and retains only explicit foreground captures (explicit=%s)", async explicit => {
  const h = await fixture(`console.log('ready'); function finish() { console.log('late'); } ${untilReleased}`);
  const directory = join(h.dir, "capture");
  const artifactPath = explicit ? join(directory, "chosen.txt") : undefined;
  vi.stubEnv("CLAI_ARTIFACT_DIR", directory);
  const saving = vi.spyOn(settings, "shouldSaveToolOutput").mockReturnValue(true);
  try {
    const execution = shellExec({ ...h.args, noArtifact: false, artifactPath });
    await h.ready;
    await vi.waitFor(async () => expect(await readdir(directory)).toHaveLength(1));
    const id = h.offers[0]!;
    expect(h.manager.backgroundShell(session, id)?.ok).toBe(true);
    await writeFile(join(h.dir, "release"), "");
    const result = await execution;
    await h.terminal;
    expect(result.outputPath).toBe(h.manager.getJob(id)!.stdoutArtifact);
    expect(await readFile(result.outputPath!, "utf8")).toContain("ready\nlate\n");
    if (artifactPath) {
      expect(await readFile(artifactPath, "utf8")).toBe("ready\n");
    } else {
      await vi.waitFor(async () => expect(await readdir(directory)).toEqual([]));
    }
  } finally {
    saving.mockRestore();
    vi.unstubAllEnvs();
  }
});

it("retries a failed transfer on the same process after the registry is repaired", async () => {
  const h = await fixture(`console.log('ready ' + process.pid); function finish() { console.log('done ' + process.pid); } ${untilReleased}`);
  await writeFile(h.jobs, "not a directory");
  const execution = shellExec(h.args);
  await h.ready;
  const id = h.offers[0]!;
  expect(h.manager.backgroundShell(session, id)?.ok).toBe(false);
  await rm(h.jobs);
  expect(h.manager.backgroundShell(session, id)?.ok).toBe(true);
  expect((await execution).backgroundJob?.id).toBe(id);
  await writeFile(join(h.dir, "release"), "");
  await h.terminal;
  const output = await readFile(h.manager.getJob(id)!.stdoutArtifact, "utf8");
  expect(output).toMatch(/ready (\d+)\ndone \1\n$/);
  expect(h.notifications).toHaveLength(1);
});


describe("foreground timeout handoff", () => {
  it("continues the same process and both output streams without a retry", async () => {
    const h = await fixture(script, { parentTaskId: "t1" }, 600);
    const result = await shellExec(h.args);
    const id = h.offers[0]!;
    expect(result).toMatchObject({ ok: true, backgroundJob: { id, status: "running", responder: true } });
    expect(result.exitCode).toBeUndefined();
    expect(result.output).toContain("did not finish within 600 ms");
    expect(result.output).toContain(launchFollowUp(id, true));
    expect(h.manager.backgroundShell(session, id)).toBeUndefined();
    h.ac.abort();
    await h.terminal;
    const job = h.manager.getJob(id)!;
    const pid = (await readFile(join(h.dir, "runs"), "utf8")).trim();
    expect(pid).toMatch(/^\d+$/);
    expect(await readFile(job.stdoutArtifact, "utf8")).toBe(`$ ${command}\n\nready ${pid}\ndone ${pid}\n`);
    expect(await readFile(job.stderrArtifact, "utf8")).toBe("early error\nlate error\n");
    expect(h.offers).toEqual([id, undefined]);
    expect(h.notifications).toHaveLength(1);
    expect(h.manager.claimNextResponderNotification(session, h.lease)).toMatchObject({ jobId: id, status: "exited", exitCode: 0 });
  });

  it("promotes the expiring shell even when a newer command owns Ctrl+B, then allows stop", async () => {
    const h = await fixture(`console.log('ready'); function finish() {} ${untilReleased}`, {}, 1000);
    const first = shellExec(h.args);
    await h.ready;
    const offerForeground = h.manager.offerForegroundShell(command, {
      ownerSessionId: session, monitor: { ...monitor, toolEventId: "newer" }, cwd: h.dir,
    });
    const second = shellExec({ ...h.args, timeoutMs: 9000, offerForeground });
    await vi.waitFor(() => expect(h.offers).toHaveLength(2));
    const [id, newer] = h.offers;
    expect((await first).backgroundJob?.id).toBe(id);
    expect(h.offers.at(-1)).toBe(newer);
    expect((await h.manager.stopJob(id!)).ok).toBe(true);
    await h.terminal;
    await writeFile(join(h.dir, "release"), "");
    expect(await second).toMatchObject({ ok: true, exitCode: 0 });
    expect(h.manager.getPendingNotifications(session)).toMatchObject([{ jobId: id, status: "killed" }]);
    expect(h.manager.getRunningJobs(session)).toEqual([]);
  }, 15000);

  it.each(["expired", "persist"])("stops on %s failure instead of leaving an untracked process", async failure => {
    const authorization = failure === "expired" ? { target: "fixture", expiresAt: new Date(0).toISOString() } : undefined;
    const h = await fixture(`setInterval(() => {}, 1000);`, { authorization }, 400);
    if (failure === "persist") await writeFile(h.jobs, "not a directory");
    const result = await shellExec(h.args);
    expect(result).toMatchObject({ ok: false, exitCode: 124 });
    expect(result.output).toContain("Responder handoff failed");
    expect(result.output).toContain(failure);
    expect(h.manager.getRunningJobs(session)).toEqual([]);
    expect(h.notifications).toEqual([]);
    expect(h.offers.at(-1)).toBeUndefined();
  });
});
