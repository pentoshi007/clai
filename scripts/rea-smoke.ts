import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpManager } from "../src/mcp/manager.js";
import { McpRuntime } from "../src/mcp/runtime.js";
import { detectRea, runReaMaintenance } from "../src/rea/install.js";
import { runReaNode } from "../src/rea/node.js";
import { reaTools } from "../src/rea/connection.js";
import { manageRea, reaAvailability } from "../src/rea/runtime.js";
import { REA_INDEX_CHARS, reaToolIndex } from "../src/rea/tool-index.js";
import { REA_SERVER } from "../src/rea/workflow.js";

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

const work = await mkdtemp(join(process.env.CLAI_REA_SMOKE_ROOT ?? tmpdir(), "clai-rea-smoke-"));
const previousData = process.env.CLAI_DATA_DIR;
process.env.CLAI_DATA_DIR = join(work, "data");
const workspace = join(work, "workspace");
await mkdir(workspace);
const runtime = new McpRuntime({ manager: new McpManager({ discovery: {
  workspaceFolder: workspace, homeDir: join(work, "home"), env: {}, platform: process.platform,
} }) });

try {
  const started = performance.now();
  const installed = await runReaMaintenance("install", { portableRuntime: true });
  if (!installed.ok) throw new Error(installed.reason);
  console.log(JSON.stringify({ phase: "install", rea: installed.installation.version, node: await runReaNode(installed.installation.node, ["--version"]), ms: Math.round(performance.now() - started) }));
  const status = await manageRea(runtime, "status");
  if (!status.ok || runtime.getState().snapshot.statuses.length !== 0) throw new Error("Status unexpectedly started a server");
  const enabled = await runtime.agentEnable(REA_SERVER);
  if (!enabled.ok) throw new Error(enabled.output);
  const tools = reaTools(runtime);
  const index = reaToolIndex(tools, REA_INDEX_CHARS, reaAvailability(runtime));
  if (!enabled.output.includes(index) || index.length > REA_INDEX_CHARS) throw new Error("Invalid REA index");
  const names = new Set(index.split("\n").slice(1).flatMap(line => line.split(" ").map(item => item.split(/[(!~#^%@]/, 1)[0])));
  const unlisted = tools.filter(tool => !names.has(tool.toolName));
  if (tools.length < 100 || unlisted.length > 0) throw new Error(`Tool index lists ${tools.length - unlisted.length} of ${tools.length} tools`);
  const prerequisites = new Map(tools.map(tool => [tool.canonicalName, tool.prerequisites]));
  const lookup = performance.now();
  for (const tool of tools) {
    const catalog = await runtime.agentTools(REA_SERVER, { query: tool.toolName });
    const listed = [...catalog.output.matchAll(/^- (mcp\.\S+) \[/gm)].map(match => match[1]!);
    const allowed = new Set([tool.canonicalName]);
    const unexpected = listed.filter(name => {
      if (!allowed.has(name)) return true;
      prerequisites.get(name)?.forEach(prerequisite => allowed.add(prerequisite));
      return false;
    });
    if (!catalog.ok || listed[0] !== tool.canonicalName || unexpected.length > 0) {
      throw new Error(`Exact schema lookup failed for ${tool.toolName}`);
    }
  }
  console.log(JSON.stringify({ phase: "catalog", tools: tools.length, ms: Math.round(performance.now() - lookup) }));
  const name = `mcp.${REA_SERVER}.inspect_go_binary`;
  const rejected = await runtime.callTool(name, { path: installed.installation.node, remembered_option: true });
  if (rejected.ok || !rejected.output.includes(`Accepted arguments for ${name}`)) throw new Error(rejected.output);
  const analysis = await runtime.callTool(name, { path: installed.installation.node });
  await writeFile(join(work, "evidence.txt"), analysis.output);
  if (!analysis.ok) throw new Error(analysis.output);
  if (!analysis.output.includes(await sha256File(installed.installation.node))) throw new Error("REA analysed a different file than the one requested");
  console.log(JSON.stringify({ phase: "analysis", tools: runtime.getState().activeToolCount, indexChars: index.length, contextChars: runtime.promptContext({ nativeTools: true })?.length, evidenceBytes: Buffer.byteLength(analysis.output), sample: analysis.output.slice(0, 350) }));
  const disabled = await manageRea(runtime, "disable");
  if (!disabled.ok || runtime.getState().activeToolCount !== 0) throw new Error("Disable did not stop REA");
  if ((await detectRea()).state !== "ready") throw new Error("Disable removed the installation");
  console.log(JSON.stringify({ phase: "complete", ok: true, ms: Math.round(performance.now() - started) }));
} finally {
  await runtime.closeAll();
  if (previousData === undefined) delete process.env.CLAI_DATA_DIR;
  else process.env.CLAI_DATA_DIR = previousData;
  if (process.env.CLAI_REA_SMOKE_KEEP !== "1") await rm(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  else console.log(`Artifacts: ${work}`);
}
