import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  RUNTIME_CHILD_ENV,
  RUNTIME_SESSION_ENV,
  RUNTIME_SOCKET_ENV,
  RUNTIME_TOKEN_ENV,
  RUNTIME_VIEWS_ENV,
  adoptRuntimeChildEnvironment,
  isIndependentRuntimeChild,
  runtimeChildSessionId,
  runtimeChildValue,
} from "../../src/session-runtime/launch.js";

const environment = {
  [RUNTIME_CHILD_ENV]: "1",
  [RUNTIME_SESSION_ENV]: "runtime-session",
  [RUNTIME_SOCKET_ENV]: "/tmp/runtime.sock",
  [RUNTIME_TOKEN_ENV]: "a".repeat(64),
  [RUNTIME_VIEWS_ENV]: "1",
};

afterEach(() => vi.unstubAllEnvs());

function inheritedRuntimeKeys(): string[] {
  const probe = spawnSync(process.execPath, ["-e", "process.stdout.write(JSON.stringify(Object.keys(process.env).filter((key) => key.startsWith('CLAI_RUNTIME_'))))"], { encoding: "utf8" });
  return JSON.parse(probe.stdout) as string[];
}

describe("runtime child environment", () => {
  it("keeps the child's session identity while hiding its socket and token from subprocesses", () => {
    for (const [key, value] of Object.entries(environment)) vi.stubEnv(key, value);
    expect(inheritedRuntimeKeys().sort()).toEqual(Object.keys(environment).sort());

    adoptRuntimeChildEnvironment();

    expect(inheritedRuntimeKeys()).toEqual([]);
    for (const key of Object.keys(environment)) expect(process.env[key]).toBeUndefined();
    expect(runtimeChildSessionId()).toBe("runtime-session");
    expect(isIndependentRuntimeChild()).toBe(true);
    expect(runtimeChildValue(RUNTIME_SOCKET_ENV)).toBe("/tmp/runtime.sock");
  });

  it("ignores runtime variables that appear after adoption", () => {
    adoptRuntimeChildEnvironment({});
    vi.stubEnv(RUNTIME_CHILD_ENV, "1");
    vi.stubEnv(RUNTIME_SESSION_ENV, "spoofed");
    expect(runtimeChildSessionId()).toBeUndefined();
  });
});
