import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatToolContext, saveToolOutput } from "../src/agent/tool-output-formatting.js";
import { getConfig, updateConfig } from "../src/store/config.js";
import { store } from "../src/store/config/endpoints.js";
import { shellExec, spawnArgv } from "../src/tools/shell.js";

let directory: string;
let artifacts: string;
let script: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "clai-output-saving-"));
  artifacts = join(directory, "outputs");
  script = join(directory, "command.cjs");
  await writeFile(script, 'process.stdout.write("OUTPUT_SAVING_PROBE\\n")');
  vi.stubEnv("CLAI_ARTIFACT_DIR", artifacts);
  updateConfig({ saveToolOutputs: undefined, privateMode: false });
});

afterEach(async () => {
  store.delete("saveToolOutputs");
  updateConfig({ privateMode: false });
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

const runners = {
  shell: () => shellExec({ command: `"${process.execPath}" "${script}"`, timeoutMs: 5_000 }),
  argv: () => spawnArgv({ command: process.execPath, argv: [script], timeoutMs: 5_000 }),
  snapshot: async () => ({
    ok: true,
    output: "OUTPUT_SAVING_PROBE",
    outputPath: await saveToolOutput({ name: "fs.read", args: {} }, "OUTPUT_SAVING_PROBE"),
  }),
};

describe.each(Object.entries(runners))("%s automatic output saving", (_name, run) => {
  it("defaults off without creating an output directory or advertising a path", async () => {
    expect(getConfig().saveToolOutputs).toBe(false);
    const result = await run();
    expect(result.ok).toBe(true);
    expect(result.output).toContain("OUTPUT_SAVING_PROBE");
    expect(result.outputPath).toBeUndefined();
    expect(existsSync(artifacts)).toBe(false);
    expect(formatToolContext({ name: "shell.exec", args: {} }, result)).not.toMatch(/saved to|Full artifact/);
  });

  it("writes a readable artifact only after opting in", async () => {
    updateConfig({ saveToolOutputs: true });
    const result = await run();
    expect(result.ok).toBe(true);
    expect(result.outputPath).toBeTruthy();
    expect(readFileSync(result.outputPath!, "utf8")).toContain("OUTPUT_SAVING_PROBE");
    expect(formatToolContext({ name: "shell.exec", args: {} }, result)).toContain(result.outputPath);
  });

  it("stops saving subsequent commands when switched back off", async () => {
    updateConfig({ saveToolOutputs: true });
    expect((await run()).outputPath).toBeTruthy();
    await rm(artifacts, { recursive: true, force: true });
    updateConfig({ saveToolOutputs: false });
    expect((await run()).outputPath).toBeUndefined();
    expect(existsSync(artifacts)).toBe(false);
  });

  it("honors private mode even when saving is enabled", async () => {
    updateConfig({ saveToolOutputs: true, privateMode: true });
    expect((await run()).outputPath).toBeUndefined();
    expect(existsSync(artifacts)).toBe(false);
  });
});

it("keeps simultaneous snapshots for the same tool separate", async () => {
  updateConfig({ saveToolOutputs: true });
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const inputs = ["first", "second", "third"];
    const paths = await Promise.all(inputs.map(text => saveToolOutput({ name: "shell.exec", args: {} }, text)));
    expect(new Set(paths).size).toBe(inputs.length);
    expect(paths.map(path => readFileSync(path!, "utf8").trim())).toEqual(inputs);
  } finally {
    vi.useRealTimers();
  }
});

it("preserves an explicitly requested capture while automatic saving is off", async () => {
  const outputPath = join(directory, "explicit.txt");
  const result = await spawnArgv({ command: process.execPath, argv: [script], artifactPath: outputPath });
  expect(result.outputPath).toBe(outputPath);
  expect(readFileSync(outputPath, "utf8")).toContain("OUTPUT_SAVING_PROBE");
});

it("keeps noArtifact authoritative when automatic saving is enabled", async () => {
  updateConfig({ saveToolOutputs: true });
  const result = await spawnArgv({ command: process.execPath, argv: [script], noArtifact: true });
  expect(result.outputPath).toBeUndefined();
  expect(existsSync(artifacts)).toBe(false);
});

const oversized = "é".repeat(3000) + "MIDDLE\n" + "界".repeat(2000);
const shellCall = { name: "shell.exec", args: { command: "node" } };

it("keeps a single byte-bounded preview and the complete saved command output", async () => {
  updateConfig({ saveToolOutputs: true });
  await writeFile(script, `process.stdout.write(${JSON.stringify(oversized)})`);
  const result = await runners.shell();
  expect(result.stats?.bytesDropped).toBe(7);
  expect(readFileSync(result.outputPath!, "utf8")).toBe(oversized);
  const context = formatToolContext(shellCall, result);
  expect(context).toContain("7 bytes omitted from shell preview");
  expect(context).not.toContain("MIDDLE");
  expect(context).toContain(result.outputPath);
});

it.each([false, true])("does not persist oversized previews with saving disabled or private mode enabled (private: %s)", async privateMode => {
  updateConfig({ saveToolOutputs: privateMode, privateMode });
  await writeFile(script, `process.stdout.write(${JSON.stringify(oversized)})`);
  const result = await runners.shell();
  const context = formatToolContext(shellCall, result);
  expect(result.outputPath).toBeUndefined();
  expect(existsSync(artifacts)).toBe(false);
  expect(context).toContain("7 bytes omitted from shell preview");
  expect(context).toContain("Full body was not persisted");
});

it("stops a capped artifact before a split UTF-8 character and does not advertise it as complete", async () => {
  const artifactPath = join(directory, "capped.txt");
  await writeFile(script, 'process.stdout.write("é界😀a")');
  const result = await spawnArgv({ command: process.execPath, argv: [script], artifactPath, maxCaptureBytes: 6 });
  expect(result.stats?.captureLimitHit).toBe(true);
  expect(readFileSync(artifactPath, "utf8")).toBe("é界");
  const context = formatToolContext(shellCall, result);
  expect(context).toContain(`Partial artifact: ${artifactPath}`);
  expect(context).not.toContain("Full output saved");
});

it("flushes pending decoder text to both the preview and artifact at process exit", async () => {
  updateConfig({ saveToolOutputs: true });
  await writeFile(script, "process.stdout.write(Buffer.from([65, 0xf0, 0x9f]))");
  const result = await runners.shell();
  expect(result.output).toBe("A\uFFFD");
  expect(result.stats).toMatchObject({ bytesRead: 3, bytesDropped: 0 });
  expect(readFileSync(result.outputPath!, "utf8")).toBe(result.output);
});
