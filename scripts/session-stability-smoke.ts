import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { countTokens } from "gpt-tokenizer";
import type { GenerationProgress } from "../src/llm/generation-metrics.js";
import { GenerationProgressTracker } from "../src/llm/generation-progress.js";
import { RendererLifecycle } from "../src/ui-core/bootstrap/lifecycle.js";
import { footerMetrics } from "../src/ui-core/rendering/footer-metrics.js";

const limit = 10 * 1024 * 1024;
const workers = ["a", "b", "c", "d"];
const events = Array.from({ length: 12 }, (_, i) => i);
const content = "large record ".repeat(45_000);

async function writeBurst(id: string): Promise<void> {
  const { auditLog } = await import("../src/store/logs.js");
  const lifecycle = new RendererLifecycle({ handle: { start() {}, destroy() {} } });
  await lifecycle.start();
  for (const index of events) {
    void auditLog(`${id}.${index}`, index === 0 ? { content } : {});
  }
  await auditLog(`${id}.end`);
  assert.equal(lifecycle.isDestroyed, false);
  await lifecycle.shutdown();
}

async function verifyRotation(directory: string): Promise<void> {
  const { getLogPath } = await import("../src/store/logs.js");
  const path = getLogPath();
  await writeFile(path, "previous");
  await truncate(path, limit);
  const script = process.argv[1];
  const args = script?.endsWith(".ts") ? [...process.execArgv, script] : [];
  const run = promisify(execFile);
  const results = await Promise.allSettled(workers.map(id =>
    run(process.execPath, [...args, "--worker", id], { timeout: 30_000, windowsHide: true }),
  ));
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
    assert.doesNotMatch(result.value.stderr, /unhandled|uncaught|clai: audit/i);
  }
  assert.equal((await stat(`${path}.1`)).size, limit);
  assert.deepEqual((await readdir(directory)).sort(), [basename(path), `${basename(path)}.1`]);
  const rows = (await readFile(path, "utf8")).trim().split("\n");
  const actual = rows.map(line => {
    const { event, payload } = JSON.parse(line);
    if (event.endsWith(".0")) assert.equal(payload.content === content, true);
    return event;
  });
  const expected = workers.flatMap(id => [...events, "end"].map(index => `${id}.${index}`));
  assert.deepEqual(actual.sort(), expected.sort());
  console.log(`rotation: ${workers.length} processes, ${actual.length} intact records, one archive`);
}

function verifyRate(): void {
  const context = { contextTokens: 42, contextLimit: 128_000, lastCompletionTokens: 0, sessionPromptTokens: 0, sessionCompletionTokens: 0, exact: true };
  let current: GenerationProgress | undefined;
  const tracker = new GenerationProgressTracker(value => { current = value; }, performance.now() - 1_000);
  const rate = (width: number, unicode: boolean) => footerMetrics(context, current, width, unicode).rate;
  assert.equal(rate(40, false), "-- tps");
  const text = JSON.stringify({ path: "résumé.ts", oldText: "hello", newText: "你好" });
  tracker.observe({ type: "tool_call_started", index: 0, name: "fs.edit" });
  tracker.observeToolArguments(0, text);
  assert.equal(current?.outputTokens, countTokens(text));
  assert.match(rate(40, false) ?? "", /^~\d+\.\d tps$/);
  current = tracker.finish(2_000, { promptTokens: 500, completionTokens: 80, totalTokens: 580, exact: true });
  for (const width of [24, 40, 80, 120]) {
    assert.equal(rate(width, true), "40.0 tps");
    assert.equal(rate(width, false), "40.0 tps");
  }
  console.log("fs.edit: estimated then exact TPS in ASCII and Unicode at 24–120 columns");
}

async function main(): Promise<void> {
  const worker = process.argv.indexOf("--worker");
  if (worker >= 0) return writeBurst(process.argv[worker + 1]!);
  const directory = await mkdtemp(join(tmpdir(), "clai rotation 测试-"));
  process.env.CLAI_LOG_DIR = directory;
  try {
    await verifyRotation(directory);
    verifyRate();
    console.log(`session stability passed: ${process.platform}/${process.arch}`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

await main();
