import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";

const sessionAffinityStorage = new AsyncLocalStorage<{ id: string; identity: string }>();

export function withSessionAffinity<T>(
  sessionId: string,
  run: () => T,
): T {
  const current = sessionAffinityStorage.getStore();
  if (current?.id === sessionId) return run();
  return sessionAffinityStorage.run({
    id: sessionId,
    identity: createHash("sha256").update(sessionId).digest("hex"),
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
  return session && (session.includes(":subagent:") || session.endsWith(":auxiliary")) ? session : undefined;
}
