import { vi } from "vitest";
import { buildWireResponse, type ConformanceScenario, type WireFamily } from "../conformance/wire-fixtures.js";
import type { CapturedCall } from "./opencode-go-fixtures.js";

export const published = {
  id: "live-agent",
  context_length: 69001,
  max_output_tokens: 5031,
  reasoning_efforts: ["none", "high"],
  supports_image_input: true,
  supports_tools: true,
};

const routes: Record<string, WireFamily> = {
  "/chat/completions": "chat_completions",
  "/responses": "meta_responses",
  "/messages": "anthropic_messages",
};

export function captureWire(endpoint: string, row: Record<string, unknown> = published, scenario: ConformanceScenario = "reasoning") {
  const calls: CapturedCall[] = [];
  const family = routes[endpoint];
  if (!family) throw new Error(`Unexpected API ${endpoint}`);
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/models")) return Response.json({ data: [{ ...row, supported_endpoints: [endpoint] }] });
    if (!url.endsWith(endpoint)) throw new Error(`Unexpected URL ${url}`);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ url, headers: Object.fromEntries(new Headers(init?.headers)), body });
    return buildWireResponse(family, body.stream ? "stream" : "complete", scenario, String(body.model));
  });
  return calls;
}
