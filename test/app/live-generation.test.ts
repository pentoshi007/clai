import { afterEach, expect, it, vi } from "vitest";
import { createCompositionRoot, type AppServices } from "../../src/ui-core/bootstrap/composition-root.js";
import { footerMetrics } from "../../src/ui-core/rendering/footer-metrics.js";
import { transcriptItems } from "../../src/ui-core/state/transcript-types.js";
import { installTransport } from "../conformance/fake-transport.js";

const encoder = new TextEncoder();
const turnEnd = { function: { name: "turn_end", arguments: { reason: "answered" } } };
let services: AppServices | undefined;
afterEach(() => { services?.dispose(); services = undefined; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it.each([false, true])("streams real provider throughput into the session footer before completion (aborted=%s)", async (aborted) => {
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  let wire: ReadableStreamDefaultController<Uint8Array> | undefined;
  const transport = installTransport(() => new Response(new ReadableStream<Uint8Array>({
    start(controller) { wire = controller; },
  }), { headers: { "content-type": "application/x-ndjson" } }));
  services = createCompositionRoot({
    provider: "ollama", model: "fixture-model", noHistory: true,
    persistence: { async saveSession() {}, async loadPlan() { return undefined; }, async savePlan() {}, async deletePlan() {} },
  });
  const session = services.session;
  const pending = session.submit("Reply with a short answer and do not use tools.");
  try {
    await vi.waitFor(() => { expect(transport.generations).toHaveLength(1); expect(wire).toBeDefined(); });
    now = 1_000;
    wire!.enqueue(encoder.encode(`${JSON.stringify({ message: { role: "assistant", thinking: " think".repeat(100) }, done: false })}\n`));
    await vi.waitFor(() => expect(session.getState().generation?.phase).toBe("reasoning"));
    expect(footerMetrics(session.getState().contextUsage!, session.getState().generation, 80).rate).toBe("think ~100.0 tps");
    now = 2_000;
    wire!.enqueue(encoder.encode(`${JSON.stringify({ message: { role: "assistant", content: " answer".repeat(30) }, done: false })}\n`));
    await vi.waitFor(() => expect(session.getState().generation).toEqual({ phase: "response", outputTokens: 30, durationMs: 1_000, estimated: true }));
    expect(session.getState().running).toBe(true);
    const live = session.getState();
    expect(footerMetrics(live.contextUsage!, live.generation, 80).rate).toBe("~30.0 tps");
    now = 3_000;
    await vi.waitFor(() => expect(session.getState().generation).toEqual({ phase: "response", outputTokens: 30, durationMs: 2_000, estimated: true }));
    expect(footerMetrics(session.getState().contextUsage!, session.getState().generation, 80).rate).toBe("~15.0 tps");
    now = 4_000;
    if (aborted) {
      session.abort();
    } else {
      wire!.enqueue(encoder.encode(`${JSON.stringify({ message: { role: "assistant", content: "", tool_calls: [turnEnd] }, done: true, prompt_eval_count: 1_000, eval_count: 120 })}\n`));
      wire!.close();
    }
    await pending;
    const idle = session.getState();
    expect(idle.running).toBe(false);
    expect(footerMetrics(idle.contextUsage!, idle.generation, 80).rate).toBe(aborted ? "~15.0 tps" : "~10.0 tps");
    const summary = transcriptItems(services.transcript.getState()).find((item) => item.kind === "turn-summary");
    expect(summary?.generation).toEqual(aborted ? undefined : { outputTokens: 120, durationMs: 4_000 });
  } finally {
    services.dispose();
    await pending.catch(() => undefined);
  }
}, 15_000);

it("aggregates response speed separately from provider totals that include tool calls", async () => {
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const wires: ReadableStreamDefaultController<Uint8Array>[] = [];
  const transport = installTransport(() => new Response(new ReadableStream<Uint8Array>({
    start(controller) { wires.push(controller); },
  }), { headers: { "content-type": "application/x-ndjson" } }));
  services = createCompositionRoot({
    provider: "ollama", model: "fixture-model", noHistory: true,
    persistence: { async saveSession() {}, async loadPlan() { return undefined; }, async savePlan() {}, async deletePlan() {} },
  });
  const session = services.session;
  const pending = session.submit("Read README.md, then say hi without further tools.");
  try {
    await vi.waitFor(() => expect(wires).toHaveLength(1));
    now = 3_000;
    wires[0]!.enqueue(encoder.encode(`${JSON.stringify({ message: { role: "assistant", content: "Reading.", tool_calls: [{ function: { name: "fs_read", arguments: { path: "README.md", limit: 1 } } }] }, done: false })}\n`));
    wires[0]!.enqueue(encoder.encode(`${JSON.stringify({ message: { role: "assistant", content: "" }, done: true, prompt_eval_count: 1_000, eval_count: 66 })}\n`));
    wires[0]!.close();
    await vi.waitFor(() => expect(wires).toHaveLength(2));
    now = 10_000;
    wires[1]!.enqueue(encoder.encode(`${JSON.stringify({ message: { role: "assistant", content: "hi", tool_calls: [turnEnd] }, done: false })}\n`));
    wires[1]!.enqueue(encoder.encode(`${JSON.stringify({ message: { role: "assistant", content: "" }, done: true, prompt_eval_count: 1_000, eval_count: 500 })}\n`));
    wires[1]!.close();
    await pending;
    expect(transport.generations).toHaveLength(2);
    expect(session.getState().running).toBe(false);
    const summary = transcriptItems(services.transcript.getState()).find((item) => item.kind === "turn-summary");
    expect(summary?.generation).toEqual({ outputTokens: 566, durationMs: 10_000 });
    expect(session.getState().generation).toEqual({ phase: "response", outputTokens: 3, durationMs: 10_000, estimated: true });
    expect(footerMetrics(session.getState().contextUsage!, session.getState().generation, 80).rate).toBe("~0.3 tps");
  } finally {
    services.dispose();
    await pending.catch(() => undefined);
  }
}, 15_000);
