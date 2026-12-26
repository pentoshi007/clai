import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { createCompositionRoot } from "../../src/ui-core/bootstrap/composition-root.js";
import { submitComposerPrompt } from "../../src/ui-core/composer/submit-composer-prompt.js";
import { transcriptItems } from "../../src/ui-core/state/transcript-types.js";
import { installTransport, type RecordedRequest } from "./fake-transport.js";

const ask = "What package name is in package.json?";
const duringTool = "Quote the package name in your answer.";
const duringAnswer = "Include the scope too.";
const queued = "What is two plus two?";
const tool = { id: "read-package", function: { name: "fs_read", arguments: { path: "package.json", limit: 3 } } };
const fingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function wireMessages(request: RecordedRequest) {
  const body = request.body;
  assert.ok(body && typeof body === "object" && "messages" in body && Array.isArray(body.messages));
  return body.messages.map((value: unknown) => {
    assert.ok(value && typeof value === "object" && "role" in value && "content" in value);
    return { role: value.role, text: value.content, hash: fingerprint(value) };
  });
}

function streamTransport() {
  const writers: ReadableStreamDefaultController<Uint8Array>[] = [];
  const transport = installTransport(() => new Response(new ReadableStream<Uint8Array>({
    start(writer) { writers.push(writer); },
  }), { headers: { "content-type": "application/x-ndjson" } }));
  const write = (index: number, message: object, done: boolean) => {
    const writer = writers[index]!;
    writer.enqueue(new TextEncoder().encode(JSON.stringify({ message: { role: "assistant", ...message }, done }) + "\n"));
    if (done) writer.close();
  };
  return {
    write,
    tools(index: number) {
      const body = transport.generations[index]!.body;
      assert.ok(body && typeof body === "object" && "tools" in body && Array.isArray(body.tools) && body.tools.length);
      return fingerprint(body.tools);
    },
    async request(index: number) {
      await vi.waitFor(() => expect(writers.length).toBeGreaterThan(index), { timeout: 4000 });
      return wireMessages(transport.generations[index]!);
    },
    stop() { for (const writer of writers) writer.error(new DOMException("stopped", "AbortError")); },
  };
}

afterEach(() => vi.unstubAllGlobals());

it("delivers steers after the tool batch and final stream in the same turn, then runs the queued prompt", async () => {
  const wire = streamTransport();
  const services = createCompositionRoot({
    noHistory: true, provider: "ollama", model: "llama3.1:8b", mode: "agent",
    emit(event) {
      if (event.type === "tool-started") void submitComposerPrompt(services, duringTool);
    },
  });
  const { session, transcript } = services;
  const ends = vi.fn();
  session.onTurnEnd(ends);
  const active = session.submit(ask);
  try {
    const first = await wire.request(0);
    session.toggleFollowUpMode();
    await submitComposerPrompt(services, queued);
    session.toggleFollowUpMode();
    wire.write(0, { content: "", tool_calls: [tool] }, true);
    const second = await wire.request(1);
    expect(second.slice(0, first.length).map(m => m.hash)).toEqual(first.map(m => m.hash));
    const resultIndex = second.findIndex(m => m.role === "tool");
    expect(resultIndex).toBeGreaterThanOrEqual(first.length + 1);
    expect(second[resultIndex - 1]?.role).toBe("assistant");
    expect(second[resultIndex]?.text).toContain("@pentoshi/clai");
    expect(second.slice(resultIndex + 1).filter(m => m.role === "user").map(m => m.text)).toContain(duringTool);
    wire.write(1, { content: "The package has a scoped name." }, false);
    await vi.waitFor(() => expect(transcriptItems(transcript.getState()).some(item => item.kind === "assistant" && item.text.includes("scoped name"))).toBe(true));
    await submitComposerPrompt(services, duringAnswer);
    await submitComposerPrompt(services, duringAnswer);
    wire.write(1, { content: "" }, true);
    const third = await wire.request(2);
    expect(ends).not.toHaveBeenCalled();
    expect(new Set([wire.tools(0), wire.tools(1), wire.tools(2)]).size).toBe(1);
    expect(third.slice(0, second.length).map(m => m.hash)).toEqual(second.map(m => m.hash));
    expect(third.filter(m => m.role === "user" && m.text === duringAnswer)).toHaveLength(2);
    expect(third.some(m => m.text === queued)).toBe(false);
    wire.write(2, { content: "The package name is `@pentoshi/clai`, scoped to `@pentoshi`." }, true);
    const fourth = await wire.request(3);
    expect(ends).toHaveBeenCalledTimes(1);
    expect(fourth.some(m => m.text === queued)).toBe(true);
    wire.write(3, { content: "Four." }, true);
    await vi.waitFor(() => expect(ends).toHaveBeenCalledTimes(2));
    const users = transcriptItems(transcript.getState()).filter(item => item.kind === "user");
    expect(users.map(item => item.text)).toEqual([ask, duringTool, duringAnswer, duringAnswer, queued]);
    expect(new Set(users.slice(0, -1).map(item => item.turnId)).size).toBe(1);
    expect(users.at(-1)?.turnId).not.toBe(users[0]?.turnId);
  } finally {
    services.dispose();
    wire.stop();
    await active;
  }
}, 15_000);

it("sends every waiting composer prompt in a single ordered follow-up request", async () => {
  const wire = streamTransport();
  const services = createCompositionRoot({ noHistory: true, provider: "ollama", model: "llama3.1:8b", mode: "agent" });
  const { session } = services;
  const ends = vi.fn();
  session.onTurnEnd(ends);
  const active = session.submit(ask);
  try {
    await wire.request(0);
    session.toggleFollowUpMode();
    const pending = ["First queued instruction", "Second queued instruction", "Third queued instruction"];
    for (const prompt of pending) await submitComposerPrompt(services, prompt);
    expect(session.queued()).toEqual(pending);
    wire.write(0, { content: "The package is @pentoshi/clai." }, true);
    const second = await wire.request(1);
    const followUp = second.filter(message => message.role === "user").at(-1);
    expect(followUp?.text).toBe(pending.join("\n\n"));
    expect(session.queued()).toEqual([]);
    wire.write(1, { content: "All three are noted." }, true);
    await vi.waitFor(() => expect(ends).toHaveBeenCalledTimes(2));
    expect(session.getState().running).toBe(false);
  } finally {
    services.dispose();
    wire.stop();
    await active;
  }
}, 15_000);
