import { createServer, type Server } from "node:http";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SubagentManager } from "../../src/agent/subagents/manager.js";
import { SubagentInbox } from "../../src/agent/turn/subagent-inbox.js";
import { getConfig, updateConfig } from "../../src/store/config.js";
import type { ProviderId } from "../../src/types.js";

const REPORT = "Status: complete\n## Findings\nThe constant is 42.\n## Evidence\nsrc/example.ts:1 exports answer = 42.\n## Next steps\nNone.\n## Coverage gaps\nNone.";

interface WireBody {
  readonly messages: { role: string; content?: unknown }[];
  readonly tools?: { function: { name: string } }[];
}

const chunk = (delta: unknown, finish: string | null) =>
  `data: ${JSON.stringify({ id: "r", object: "chat.completion.chunk", model: "fake-model", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

function toolCallReply(body: WireBody): string {
  const name = body.tools!.map((tool) => tool.function.name).find((candidate) => /^fs.read$/.test(candidate))!;
  const call = { index: 0, id: "call_1", type: "function", function: { name, arguments: JSON.stringify({ path: "src/example.ts" }) } };
  return `${chunk({ role: "assistant", tool_calls: [call] }, null)}${chunk({}, "tool_calls")}data: [DONE]\n\n`;
}

const reportReply = `${chunk({ role: "assistant", content: REPORT }, null)}${chunk({}, "stop")}data: [DONE]\n\n`;

interface Reply {
  readonly status: number;
  readonly headers?: Record<string, string>;
  readonly payload: (body: WireBody) => string;
}

const answer = (payload: (body: WireBody) => string): Reply => ({ status: 200, payload });
const refusal = (status: number, headers: Record<string, string> = {}): Reply =>
  ({ status, headers, payload: () => JSON.stringify({ error: { message: "refused" } }) });

describe("subagent against a real OpenAI-compatible endpoint", () => {
  const bodies: WireBody[] = [];
  const script: Reply[] = [];
  let server: Server;
  let root: string;
  let previous: ReturnType<typeof getConfig>["customProviders"];

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "subagent-e2e-")));
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src/example.ts"), "export const answer = 42;\n");
    server = createServer((request, response) => {
      let raw = "";
      request.on("data", (part: Buffer) => { raw += part.toString("utf8"); });
      request.on("end", () => {
        if (!request.url!.endsWith("/chat/completions")) {
          response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "fake-model" }] }));
          return;
        }
        const body = JSON.parse(raw) as WireBody & { stream?: boolean };
        if (!body.stream) {
          response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "p", model: "fake-model", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }));
          return;
        }
        bodies.push(body);
        const reply = script.shift()!;
        const type = reply.status === 200 ? "text/event-stream" : "application/json";
        response.writeHead(reply.status, { "content-type": type, ...reply.headers }).end(reply.payload(body));
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as { port: number };
    previous = getConfig().customProviders;
    process.env.LOCAL_FAKE_KEY = "local-fake-key-123456";
    updateConfig({ customProviders: [{ id: "local-fake", displayName: "Local fake", baseUrl: `http://127.0.0.1:${port}/v1`, defaultModel: "fake-model", api: "chat-completions", keyEnv: "LOCAL_FAKE_KEY" }] });
  });

  beforeEach(() => {
    bodies.length = 0;
    script.length = 0;
  });

  afterAll(async () => {
    updateConfig({ customProviders: previous });
    delete process.env.LOCAL_FAKE_KEY;
    await new Promise<void>((done) => server.close(() => done()));
    await rm(root, { recursive: true, force: true });
  });

  const startChild = () => {
    const manager = new SubagentManager("parent");
    manager.setEnabled(true);
    const run = manager.start({ title: "Read answer", prompt: "What is answer?", cwd: root, provider: "local-fake" as ProviderId, model: "fake-model" });
    return { manager, run };
  };

  it("survives a rate limit, reads a file, reports and delivers with a stable cache prefix", async () => {
    script.push(refusal(429, { "retry-after": "1" }), answer(toolCallReply), answer(() => reportReply));
    const { manager, run } = startChild();
    const settled = await manager.wait(run.id, 20_000);
    expect(settled).toMatchObject({ status: "completed", report: REPORT });
    expect(bodies).toHaveLength(3);
    expect(bodies[1]).toEqual(bodies[0]);
    expect(bodies[2]!.messages.slice(0, bodies[1]!.messages.length)).toEqual(bodies[1]!.messages);
    expect(bodies[2]!.tools).toEqual(bodies[1]!.tools);
    expect(JSON.stringify(bodies[2]!.messages.at(-1))).toContain("export const answer = 42;");
    const messages = [{ role: "user" as const, content: "Ask" }];
    new SubagentInbox(manager, "parent", messages).prepare({ maxRequestTokens: 100_000, estimateTokens: () => 0 });
    expect(messages.at(-1)!.content).toContain("The constant is 42.");
    manager.dispose();
  }, 30_000);

  it("continues a failed child from its exact conversation when the parent follows up", async () => {
    script.push(answer(toolCallReply), refusal(401), answer(() => reportReply));
    const { manager, run } = startChild();
    expect(await manager.wait(run.id, 20_000)).toMatchObject({ status: "error", recovery: "exact" });
    expect(manager.restart(run.id, { prompt: "Report the constant now" })).toMatchObject({ attempt: 2, recovery: "exact" });
    expect(await manager.wait(run.id, 20_000)).toMatchObject({ status: "completed", report: REPORT });
    expect(bodies).toHaveLength(3);
    expect(bodies[2]!.messages.slice(0, -1)).toEqual(bodies[1]!.messages);
    expect(bodies[2]!.tools).toEqual(bodies[1]!.tools);
    expect(JSON.stringify(bodies[2]!.messages.at(-1))).toContain("Report the constant now");
    manager.dispose();
  }, 30_000);
});
