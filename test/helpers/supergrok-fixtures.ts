import { vi } from "vitest";
import { encodeSupergrokCredential, type SupergrokCredential } from "../../src/llm/supergrok/supergrok-credential.js";

export interface RecordedCall {
  readonly url: URL;
  readonly headers: Headers;
  readonly text: string;
}

type Reply = Response | ((call: RecordedCall) => Response | Promise<Response>);

export const LIVE_MODELS = {
  data: [
    {
      id: "grok-9-nova",
      model: "grok-9-nova",
      context_window: 750_000,
      max_completion_tokens: 64_000,
      reasoning_efforts: [{ value: "max" }, { value: "high", default: true }, { value: "low" }],
      input_modalities: ["text", "image"],
    },
    { id: "grok-4.6", contextWindow: 500_000, reasoningEfforts: [{ value: "high", default: true }, { value: "low" }] },
    { id: "grok-secret", hidden: true },
  ],
};

export function fixtureJwt(claims: Record<string, unknown>): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none" })}.${encode(claims)}.signature`;
}

export function fixtureCredential(account: string, overrides: Partial<SupergrokCredential> = {}): SupergrokCredential {
  return {
    accessToken: `access-${account}-1`,
    refreshToken: `refresh-${account}-1`,
    expiresAt: Date.now() + 3_600_000,
    accountId: account,
    email: `${account}@test.invalid`,
    ...overrides,
  };
}

export function fixtureKey(account: string, overrides: Partial<SupergrokCredential> = {}): string {
  return encodeSupergrokCredential(fixtureCredential(account, overrides));
}

export function sse(events: readonly Record<string, unknown>[]): Response {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

export function completedStream(text: string, usage: Record<string, unknown> = { input_tokens: 10, output_tokens: 2, total_tokens: 12 }): Response {
  const item = { type: "message", id: `msg_${text}`, role: "assistant", content: [{ type: "output_text", text }] };
  return sse([
    { type: "response.output_text.delta", output_index: 0, delta: text },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: "resp", status: "completed", output: [item], usage } },
  ]);
}

export function stubXai(routes: Record<string, Reply | Reply[]>): RecordedCall[] {
  const calls: RecordedCall[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const call = { url, headers: new Headers(init.headers), text: String(init.body ?? "") };
    calls.push(call);
    const route = routes[`${url.pathname}${url.search}`] ?? routes[url.pathname];
    const reply = Array.isArray(route) ? route.shift() : route;
    if (reply) return typeof reply === "function" ? reply(call) : reply.clone();
    if (url.pathname === "/v1/models-v2") return Response.json(LIVE_MODELS);
    if (url.pathname === "/v1/models") return Response.json({ data: [] });
    throw new Error(`Unexpected request: ${url}`);
  }));
  return calls;
}

export function callsTo(calls: readonly RecordedCall[], path: string): RecordedCall[] {
  return calls.filter(({ url }) => url.pathname === path);
}
