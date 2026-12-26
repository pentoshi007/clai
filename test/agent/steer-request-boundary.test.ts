import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import { withSteerRequest } from "../../src/agent/turn/loop/steer-staging.js";
import { recoverDispatchOverLimit } from "../../src/agent/turn/loop/round-request.js";
import { RequestOverLimitError } from "../../src/agent/request-accounting.js";
import { createTurnCounters } from "../../src/agent/turn/turn-counters.js";
import type { AgentEvent } from "../../src/agent/events.js";
import { SessionPromptQueue } from "../../src/app/controllers/session-prompt-queue.js";
import type { ChatMessage } from "../../src/types.js";

function setup() {
  const queue = new SessionPromptQueue({
    isRunning: () => true, abort: vi.fn(), notifyState: vi.fn(), notice: vi.fn(),
    runTurn: async () => { throw new Error("unexpected queue drain"); },
  });
  const accepted = vi.fn();
  const steering = queue.beginSteering(accepted);
  const messages: ChatMessage[] = [{ role: "system", content: "prefix" }, { role: "user", content: "original ask" }];
  return {
    queue, accepted, steer: (text: string) => queue.enqueue(text, { delivery: "steer" }),
    deps: { messages, steering, counters: createTurnCounters(), loop: { provider: "openai" as const, model: "gpt-4o" },
      options: { onMessages: vi.fn<(messages: ChatMessage[]) => void>() },
      emit: vi.fn<(e: AgentEvent) => void>(), writeNotice: vi.fn() },
  };
}

it("keeps a rejected tail out of compaction and saved history, then commits exactly once on retry", async () => {
  const { deps, queue, accepted, steer } = setup();
  const error = new RequestOverLimitError("dispatch blocked");
  steer("steer");
  const rejected = withSteerRequest(deps, async (wire) => {
    expect(wire.at(-1)?.content).toBe("steer");
    expect(deps.messages.at(-1)?.content).toBe("original ask");
    throw error;
  });
  await expect(rejected).rejects.toBe(error);
  await recoverDispatchOverLimit({
    messages: deps.messages, estimateNextRequestTokens: m => m.length,
    maybeAutoCompact: async () => {
      expect(deps.messages.map(m => m.content)).toEqual(["prefix", "original ask"]);
      expect(deps.options.onMessages).not.toHaveBeenCalled();
      expect(queue.snapshot()).toEqual(["steer"]);
      deps.messages.splice(0, 2, { role: "system", content: "compacted" });
    },
  }, error);
  await withSteerRequest(deps, async (wire, submit) => {
    expect(wire.map(m => m.content)).toEqual(["compacted", "steer"]);
    submit();
    expect(deps.options.onMessages).toHaveBeenCalledWith([{ role: "user", content: "steer" }]);
    submit();
  });
  expect(accepted).toHaveBeenCalledOnce();
  expect(queue.snapshot()).toEqual([]);
  expect(deps.messages.map(m => m.content)).toEqual(["compacted", "steer"]);
});

it("sends file references and image bytes on the current route, and keeps tool-selection prompts for turn setup", async () => {
  const dir = await mkdtemp(join(tmpdir(), "clai-steer-image-"));
  const image = join(dir, "picture.png");
  const pixels = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==";
  const { deps, queue, accepted, steer } = setup();
  const text = "look at " + pathToFileURL(image).href;
  try {
    await writeFile(image, Buffer.from(pixels, "base64"));
    steer("read @package.json");
    steer(text);
    await withSteerRequest(deps, async (wire, submit) => {
      expect(wire.slice(2).map(m => m.content)).toEqual(["read @package.json", text]);
      expect(wire.at(-1)?.images?.[0]?.dataBase64).toBe(pixels);
      expect(deps.messages).toHaveLength(2);
      submit();
    });
    expect(deps.emit).toHaveBeenCalledWith({ type: "user-steer", text, displayPrompt: "look at [Image 1]" });
    steer("another question");
    steer("use @mcp:docs for the follow-up");
    await withSteerRequest(deps, async (wire, submit) => {
      expect(wire).toHaveLength(4);
      submit();
    });
    expect(accepted).toHaveBeenCalledTimes(2);
    expect(deps.writeNotice).toHaveBeenCalledWith("info", expect.stringContaining("queued for a separate turn"));
    expect(queue.snapshot()).toEqual(["another question", "use @mcp:docs for the follow-up"]);
    expect(deps.steering.pending()).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("does not let newer steers pass a follow-up that requires turn setup", async () => {
  const { deps, queue, steer, accepted } = setup();
  steer("use @mcp:docs for this");
  steer("include the first page");
  await withSteerRequest(deps, async (wire, submit) => {
    expect(wire).toHaveLength(2);
    submit();
  });
  steer("also quote it");
  expect(deps.steering.pending()).toBe(false);
  expect(deps.steering.claim()).toBeUndefined();
  expect(accepted).not.toHaveBeenCalled();
  expect(queue.snapshot()).toEqual(["use @mcp:docs for this", "include the first page", "also quote it"]);
});
