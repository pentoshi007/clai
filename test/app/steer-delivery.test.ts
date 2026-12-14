import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentPort, RunTurnHandlers, RunTurnRequest } from "../../src/app/ports/agent-port.js";
import type { PersistencePort } from "../../src/app/ports/persistence-port.js";
import { SessionController } from "../../src/app/controllers/session-controller.js";
import { createCurrentPersistencePort } from "../../src/app/adapters/current-store-adapter.js";
import { createCurrentAgentPort } from "../../src/app/adapters/current-agent-adapter.js";
import type { AnyAppEvent } from "../../src/app/events/app-event.js";
import type { ChatMessage } from "../../src/types.js";
import { createTurnOutcome } from "../../src/agent/turn-outcome.js";
import { loadQueuedPrompts } from "../../src/store/session-queue.js";
import { applyAppEvent } from "../../src/ui-core/state/transcript/apply-app-event.js";
import { EMPTY_TRANSCRIPT_STATE, transcriptItems } from "../../src/ui-core/state/transcript-types.js";
import { installTransport, type FakeTransport } from "../conformance/fake-transport.js";
import { ANSWER_TEXT, buildWireResponse, jsonResponse, textStreamResponse } from "../conformance/wire-fixtures.js";

const MODEL = "fixture-model";
const PROMPT = "summarize the change";
const STEER = "also cover the failure path";
const sessions: SessionController[] = [];

const persistence = (): PersistencePort => ({ ...createCurrentPersistencePort(), async saveSession() {} });
const pending = (id: string) => loadQueuedPrompts(id).map((entry) => entry.text);

interface WireContext {
  readonly value: SessionController;
  readonly body: unknown;
}

function wireSession(
  id: string,
  respond: (context: WireContext) => Response,
  onSaved?: (messages: readonly ChatMessage[]) => void,
): { value: SessionController; events: AnyAppEvent[]; transport: FakeTransport } {
  const transport = installTransport((request) => respond({ value, body: request.body }));
  const events: AnyAppEvent[] = [];
  const port = persistence();
  if (onSaved) port.saveSession = async (messages) => { onSaved(messages); };
  const value = new SessionController({
    sessionId: id,
    agent: createCurrentAgentPort(),
    persistence: port,
    emit: (event) => events.push(event),
  });
  value.setProvider("ollama");
  value.setModel(MODEL);
  sessions.push(value);
  return { value, events, transport };
}

function fakeSession(id: string, agent: AgentPort): SessionController {
  const value = new SessionController({ sessionId: id, agent, persistence: persistence(), emit: () => {} });
  sessions.push(value);
  return value;
}

function messagesOf(body: unknown): ChatMessage[] | undefined {
  const messages = (body as { messages?: unknown } | undefined)?.messages;
  return Array.isArray(messages) ? messages as ChatMessage[] : undefined;
}

function turnBodies(transport: FakeTransport, marker: string): ChatMessage[][] {
  return transport.generations
    .map((request) => messagesOf(request.body))
    .filter((messages): messages is ChatMessage[] => Boolean(messages) &&
      messages!.some((message) => message.content === marker));
}

function isFirstTurnRequest(body: unknown): boolean {
  const messages = messagesOf(body);
  return Boolean(messages) &&
    messages!.some((message) => message.content === PROMPT) &&
    !messages!.some((message) => message.role === "assistant");
}

function userRows(events: readonly AnyAppEvent[]): Array<{ text: string; turnId: string | undefined }> {
  const state = events.reduce(applyAppEvent, EMPTY_TRANSCRIPT_STATE);
  return transcriptItems(state)
    .flatMap((item) => (item.kind === "user" ? [{ text: item.text, turnId: item.turnId }] : []));
}

afterEach(() => {
  for (const value of sessions.splice(0)) value.dispose();
  vi.unstubAllGlobals();
});

describe("mid-turn steering through the session queue", () => {
  it("delivers a steer typed during the first generation as a user turn in the same turn", async () => {
    const id = "app-steer-same-turn";
    let steered = false;
    let durableDuringTurn: readonly string[] = [];
    let persisted: readonly ChatMessage[] = [];
    const { value, events, transport } = wireSession(id, ({ body, value }) => {
      if (!steered && isFirstTurnRequest(body)) {
        steered = true;
        value.enqueue(STEER, { delivery: "steer", displayPrompt: STEER });
        durableDuringTurn = pending(id);
        return buildWireResponse("ollama_chat", "stream", "answer", MODEL);
      }
      const end = { function: { name: "turn_end", arguments: { reason: "answered" } } };
      const message = { role: "assistant", content: ANSWER_TEXT, tool_calls: [end] };
      return textStreamResponse([JSON.stringify({ model: MODEL, message, done: true }) + "\n"]);
    }, (messages) => { persisted = messages; });

    const gaps: string[] = [];
    const unsubscribe = value.subscribe(() => {
      if (steered && !value.queued().includes(STEER) && !userRows(events).some(row => row.text === STEER)) gaps.push(STEER);
    });
    const result = await value.submit(PROMPT);
    unsubscribe();

    expect(gaps).toEqual([]);
    expect(result.status).toBe("completed");
    expect(steered).toBe(true);
    expect(durableDuringTurn).toEqual([STEER]);
    const sent = turnBodies(transport, PROMPT);
    expect(sent).toHaveLength(2);
    expect(sent[0]!.some((message) => message.content === STEER)).toBe(false);
    expect(sent[1]!.at(-1)).toMatchObject({ role: "user", content: STEER });
    expect(sent[1]!.slice(0, sent[0]!.length).map((message) => message.content))
      .toEqual(sent[0]!.map((message) => message.content));

    expect(pending(id)).toEqual([]);
    const rows = userRows(events);
    expect(rows.map((row) => row.text)).toEqual([PROMPT, STEER]);
    expect(new Set(rows.map((row) => row.turnId)).size).toBe(1);
    expect(persisted.some((message) => message.role === "user" && message.content === STEER)).toBe(true);
    await value.promptHistory.idle();
    expect(await value.promptHistory.count()).toBe(2);
  });

  it("keeps a steer that no turn claims durable and delivers it as the next prompt", async () => {
    const id = "app-steer-revert";
    const requests: RunTurnRequest[] = [];
    let duringTurn: readonly string[] = [];
    let value: SessionController;
    const agent: AgentPort = {
      reportsModelSubmission: true,
      async runTurn(request: RunTurnRequest, handlers: RunTurnHandlers) {
        requests.push(request);
        if (requests.length === 1) {
          value.enqueue("mid-turn steer", { delivery: "steer", displayPrompt: "mid-turn steer" });
          duringTurn = pending(id);
        }
        handlers.onEvent({ type: "model-submitted" });
        return createTurnOutcome({ status: "succeeded", answer: "done", steps: 1, remainingCriteria: [] });
      },
    };
    value = fakeSession(id, agent);

    await value.submit("first prompt");
    await value.drain();

    expect(duringTurn).toEqual(["mid-turn steer"]);
    expect(requests.map((request) => request.prompt)).toEqual(["first prompt", "mid-turn steer"]);
    expect(requests[1]!.steering?.pending()).toBe(false);
    expect(pending(id)).toEqual([]);
  });

  it("keeps an unaccepted steer out of the request and durable when the provider rejects it", async () => {
    const id = "app-steer-provider-error";
    let steered = false;
    const { value, events, transport } = wireSession(id, ({ body, value }) => {
      if (!steered && isFirstTurnRequest(body)) {
        steered = true;
        value.enqueue("never accepted", { delivery: "steer" });
      }
      return jsonResponse({ error: { message: "provider request failed", type: "invalid_request_error" } }, 400);
    });

    const result = await value.submit(PROMPT).catch(() => undefined);

    expect(result?.status).toBe("error");
    expect(turnBodies(transport, PROMPT)[0]!.some((message) =>
      message.content === "never accepted")).toBe(false);
    expect(userRows(events).some((row) => row.text === "never accepted")).toBe(false);
    expect(pending(id)).toEqual(["never accepted"]);
    expect(value.queued()).toEqual(["never accepted"]);
  }, 30_000);

  it("acknowledges an accepted steer exactly once when its generation fails mid-stream", async () => {
    const id = "app-steer-stream-failure";
    let steered = false;
    let failures = 0;
    const { value, events, transport } = wireSession(id, ({ body, value }) => {
      if (!steered && isFirstTurnRequest(body)) {
        steered = true;
        value.enqueue("steer into a failing stream", { delivery: "steer" });
        return buildWireResponse("ollama_chat", "stream", "answer", MODEL);
      }
      failures += 1;
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(
            'data: {"message":{"role":"assistant","content":"partial"}}\n\n',
          ));
          controller.error(new Error("connection reset"));
        },
      }), { status: 200, headers: { "content-type": "application/x-ndjson" } });
    });

    await value.submit(PROMPT).catch(() => undefined);

    expect(failures).toBeGreaterThan(0);
    const withSteer = turnBodies(transport, PROMPT).filter((messages) =>
      messages.some((message) => message.content === "steer into a failing stream"));
    expect(withSteer.length).toBeGreaterThan(0);
    for (const messages of withSteer) {
      expect(messages.filter((message) => message.content === "steer into a failing stream")).toHaveLength(1);
    }
    expect(userRows(events).filter((row) => row.text === "steer into a failing stream")).toHaveLength(1);
    expect(pending(id)).toEqual([]);
  }, 30_000);

  it.each(["before", "after"] as const)("preserves exactly the unsubmitted work on cancellation %s steer acknowledgement", async (boundary) => {
    const id = `app-steer-cancel-${boundary}`;
    const text = "steer during cancellation";
    const { value, events } = wireSession(id, ({ body, value }) => {
      const messages = messagesOf(body) ?? [];
      if (isFirstTurnRequest(body)) value.enqueue(text, { delivery: "steer" });
      if (boundary === "before" && messages.some(m => m.content === text)) {
        value.abort();
        throw new DOMException("cancelled", "AbortError");
      }
      return buildWireResponse("ollama_chat", "stream", "answer", MODEL);
    });
    if (boundary === "after") {
      value.subscribe(() => {
        if (events.at(-1)?.type === "user-steer" && value.getState().running) value.abort();
      });
    }
    await value.submit(PROMPT);
    const accepted = boundary === "after";
    expect(events.some(e => e.type === "turn-aborted")).toBe(true);
    expect(userRows(events).filter(row => row.text === text)).toHaveLength(accepted ? 1 : 0);
    expect(pending(id)).toEqual(accepted ? [] : [text]);
    expect(value.queued()).toEqual(pending(id));
  });

  it("keeps a steer available in memory when the session has no durable store", async () => {
    const id = "app-steer-no-history";
    const requests: RunTurnRequest[] = [];
    let duringTurn: readonly string[] = [];
    let value: SessionController;
    const agent: AgentPort = {
      reportsModelSubmission: true,
      async runTurn(request: RunTurnRequest, handlers: RunTurnHandlers) {
        requests.push(request);
        if (requests.length === 1) {
          value.enqueue("private steer", { delivery: "steer" });
          duringTurn = value.queued();
        }
        handlers.onEvent({ type: "model-submitted" });
        return createTurnOutcome({ status: "succeeded", answer: "done", steps: 1, remainingCriteria: [] });
      },
    };
    value = new SessionController({
      sessionId: id,
      agent,
      persistence: persistence(),
      noHistory: true,
      emit: () => {},
    });
    sessions.push(value);

    await value.submit("first prompt");
    await value.drain();

    expect(duringTurn).toEqual(["private steer"]);
    expect(pending(id)).toEqual([]);
    expect(requests.map((request) => request.prompt)).toEqual(["first prompt", "private steer"]);
  });

  it("leaves an ordinary queued prompt out of the mid-turn request and delivers it as its own prompt", async () => {
    const id = "app-steer-isolation";
    const requests: RunTurnRequest[] = [];
    const agent: AgentPort = {
      reportsModelSubmission: true,
      async runTurn(request: RunTurnRequest, handlers: RunTurnHandlers) {
        requests.push(request);
        handlers.onEvent({ type: "model-submitted" });
        return createTurnOutcome({ status: "succeeded", answer: "done", steps: 1, remainingCriteria: [] });
      },
    };
    const value = fakeSession(id, agent);

    value.enqueue("plain queued follow-up");
    await value.submit("first prompt");
    expect(requests[0]!.steering?.pending()).toBe(false);
    expect(pending(id)).toEqual(["plain queued follow-up"]);
    await value.drain();

    expect(requests.map((request) => request.prompt)).toEqual(["first prompt", "plain queued follow-up"]);
    expect(pending(id)).toEqual([]);
  });
});