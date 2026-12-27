import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import type { Identity } from "../identity.js";

const sessionAffinityStorage = new AsyncLocalStorage<{ id: string; tag: string; identity: string }>();

export function withSessionAffinity<T>(
  sessionId: string,
  run: () => T,
  identity?: Identity,
): T {
  const tag = identity === "hacker" ? "hacker" : "";
  const current = sessionAffinityStorage.getStore();
  if (current?.id === sessionId && (identity === undefined || current.tag === tag)) return run();
  const scopeId = tag ? `${sessionId}:${tag}` : sessionId;
  return sessionAffinityStorage.run({
    id: sessionId,
    tag,
    identity: createHash("sha256").update(scopeId).digest("hex"),
  }, run);
}

export function currentSessionAffinity(): string | undefined {
  return sessionAffinityStorage.getStore()?.id;
}

export function sessionAffinityIdentity(): string | undefined {
  return sessionAffinityStorage.getStore()?.identity;
}

export function currentIsolatedSessionAffinity(): string | undefined {
  const session = currentSessionAffinity();
  if (!session) return undefined;
  const isolated = session.includes(":subagent:") || session.endsWith(":auxiliary") || session.startsWith("preflight-");
  return isolated ? session : undefined;
}

export function sessionFallbacks<T extends object>(create: () => T): () => T {
  const main = create();
  const isolated = new Map<string, T>();
  return () => {
    const scope = currentIsolatedSessionAffinity();
    if (!scope) return main;
    const state = isolated.get(scope) ?? create();
    isolated.delete(scope);
    isolated.set(scope, state);
    if (isolated.size > 512) isolated.delete(isolated.keys().next().value!);
    return state;
  };
}
