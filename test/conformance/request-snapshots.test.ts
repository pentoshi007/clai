import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { providers } from "../../src/llm/router.js";
import { resetReasoningKnowledge } from "../../src/llm/capabilities.js";
import { withSessionAffinity } from "../../src/llm/session-affinity.js";
import { resetAntigravityRequestIdentities } from "../../src/llm/antigravity/antigravity-wire.js";
import { CONFORMANCE_ROUTES } from "./routes.js";
import { installFakeTransport } from "./fake-transport.js";
import {
  redactHeaders,
  redactUrl,
  requestForCase,
  REQUEST_CASES,
} from "./request-cases.js";

const VOLATILE_BODY_KEYS = new Set(["x-codex-installation-id"]);

const ENVIRONMENT_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/Today's date: [^\n]+/g, "Today's date: <date>"],
  [/Platform: (?:linux|darwin|win32|freebsd|openbsd|aix|sunos)/g, "Platform: <platform>"],
];

function redactEnvironment(value: string): string {
  let out = value.replaceAll(process.cwd(), "<cwd>");
  for (const [pattern, replacement] of ENVIRONMENT_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

function redactBody(body: unknown): unknown {
  if (typeof body === "string") return redactEnvironment(body);
  if (Array.isArray(body)) return body.map(redactBody);
  if (!body || typeof body !== "object") return body;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
    out[key] = VOLATILE_BODY_KEYS.has(key) ? "<generated>" : redactBody(value);
  }
  return out;
}

beforeEach(() => {
  resetReasoningKnowledge();
  vi.stubEnv("SARVAM_WIRE_API", "chat-completions");
  vi.stubEnv("OPENCODE_GO_BASE_URL", undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("serialized request snapshots", () => {
  for (const route of CONFORMANCE_ROUTES) {
    for (const requestCase of REQUEST_CASES) {
      it(`${route.id} / ${requestCase}`, async () => {
        const transport = installFakeTransport({
          family: route.family,
          mode: "complete",
          scenario: "answer",
          model: route.model,
        });
        const provider = providers[route.provider];
        const request = requestForCase(route, requestCase);
        if (route.provider === "antigravity") {
          resetAntigravityRequestIdentities();
          vi.useFakeTimers({ toFake: ["Date"] });
          vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
          try {
            await withSessionAffinity("conformance", () => provider.complete(request, route.auth));
          } finally {
            vi.useRealTimers();
          }
        } else {
          await provider.complete(request, route.auth);
        }

        const scenarioGenerations = transport.generations.filter((generation) =>
          generation.url.includes(route.urlContains) &&
          !generation.headers["x-clai-session"]?.startsWith("preflight-"),
        );
        expect(scenarioGenerations).toHaveLength(1);
        const sent = scenarioGenerations[0]!;
        const redacted = {
          url: redactUrl(sent.url),
          method: sent.method,
          headers: redactHeaders(sent.headers),
          body: redactBody(sent.body),
        };
        const serialized = JSON.stringify(redacted);
        for (const secret of [
          "conformance_key",
          "ws-conformance",
          "wk-conformance",
          "sk-conformance",
          "sarvam-conformance-key",
          "AIzaConformanceKey0000",
        ]) {
          expect(serialized).not.toContain(secret);
        }
        expect(redacted).toMatchSnapshot();
      });
    }
  }
});
