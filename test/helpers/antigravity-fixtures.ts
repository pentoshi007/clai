import { gunzipSync } from "node:zlib";
import type { ProviderAuth } from "../../src/llm/provider.js";
import type { CompletionRequest, ToolDefinition } from "../../src/types.js";

export const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==";

export const TOOL: ToolDefinition = {
  name: "fs.read",
  wireName: "fs_read",
  description: "read a file",
  parameters: {
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
  },
};

export const LOADED_ACCOUNT = {
  cloudaicompanionProject: "proj-live",
  currentTier: {
    id: "free-tier",
    name: "Antigravity",
    description: "Gemini-powered code suggestions and chat in multiple IDEs",
    upgradeSubscriptionUri:
      "https://accounts.google.com/AccountChooser?Email=fixture%40example.com&continue=https%3A%2F%2Fone.google.com%2Fai",
    upgradeSubscriptionText:
      "Upgrade to get 1,500 model requests per day with Gemini CLI and Gemini Code Assist's agent mode with Google AI Pro.",
    upgradeSubscriptionType: "GOOGLE_ONE",
  },
  allowedTiers: [
    { id: "free-tier", name: "Antigravity", isDefault: true },
    {
      id: "standard-tier",
      name: "Antigravity",
      userDefinedCloudaicompanionProject: true,
      usesGcpTos: true,
    },
  ],
  gcpManaged: false,
  upgradeSubscriptionUri: "https://codeassist.google.com/upgrade",
  paidTier: {
    id: "g1-pro-tier",
    name: "Google AI Pro · Trial",
    description: "Google AI Pro · Trial",
    upgradeSubscriptionUri: "https://antigravity.google/g1-upgrade",
    upgradeSubscriptionText:
      "Your Google AI Pro trial has lower rate limits and fewer models than paid Pro. You can upgrade to a paid Google AI Pro or Ultra plan for full access.",
    availableCredits: [
      { creditType: "GOOGLE_ONE_AI", minimumCreditAmountForUsage: "50" },
    ],
  },
  isWorkspaceUser: false,
};

export const OAUTH_USERINFO = {
  id: "109728418896572257585",
  email: "fixture@example.com",
  verified_email: true,
  name: "Fixture User",
  given_name: "Fixture",
  family_name: "User",
  picture: "https://lh3.googleusercontent.com/a/fixture=s96-c",
};

export const USER_INFO_RPC = {
  userSettings: { telemetryEnabled: true },
  regionCode: "IN",
};

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export function sseResponse(frames: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

export function wrappedSse(payload: Record<string, unknown>): string {
  return `data: ${JSON.stringify({ response: payload, traceId: "trace-1", metadata: {} })}\n\n`;
}

export function antigravityRequest(
  overrides: Partial<CompletionRequest> = {},
): CompletionRequest {
  return {
    provider: "antigravity",
    model: "gemini-helium-high",
    messages: [
      { role: "system", content: "stable system prefix" },
      { role: "user", content: "hello" },
    ],
    ...overrides,
  };
}

export function antigravityAuth(
  apiKey: string,
  extra: Partial<ProviderAuth> = {},
): ProviderAuth {
  return { apiKey, ...extra };
}

export function parseSentBody(init: RequestInit | undefined): unknown {
  const body = init?.body;
  if (body instanceof Uint8Array) {
    return JSON.parse(gunzipSync(body).toString("utf8"));
  }
  return JSON.parse(String(body));
}
