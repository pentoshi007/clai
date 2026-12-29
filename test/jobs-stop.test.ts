import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackgroundJob } from "../src/tools/jobs/types.js";

const mocks = vi.hoisted(() => ({
  groupAlive: vi.fn<(group: number | undefined) => boolean>(),
  onlyZombies: vi.fn<(group: number | undefined) => Promise<boolean>>(),
  terminate: vi.fn(),
  alive: vi.fn<(pid: number | undefined) => boolean>(),
  identity: vi.fn<(pid: number | undefined, options?: { refresh?: boolean }) => string | undefined>(),
}));

vi.mock("../src/os/process-tree.js", () => ({
  processGroupAlive: mocks.groupAlive,
  groupHasOnlyZombies: mocks.onlyZombies,
  terminateProcessTree: mocks.terminate,
}));
vi.mock("../src/tools/jobs/process-identity.js", () => ({
  processAlive: mocks.alive,
  processIdentity: mocks.identity,
}));

import {
  canSignalJobTarget,
  stopTarget,
  stopTargetWithEscalation,
} from "../src/tools/jobs/stop.js";

const originalPlatform = process.platform;

afterEach(() => {
  Object.defineProperty(process, "platform", { value: originalPlatform });
  vi.resetAllMocks();
});

const grouped = { pid: 42, processGroupId: 42, processIdentity: "hash-a" };
const ungrouped = { pid: 42, processGroupId: undefined, processIdentity: "hash-a" };

describe("job stop verification and escalation", () => {
  it("drops processGroupId on Windows and verifies identity only while live", () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    expect(stopTarget({ pid: 42, processGroupId: 42, processIdentity: "hash-a" } as BackgroundJob))
      .toEqual({ pid: 42, processGroupId: undefined, processIdentity: "hash-a" });
    mocks.alive.mockReturnValue(true);
    expect(canSignalJobTarget(ungrouped)).toBe(true);

    Object.defineProperty(process, "platform", { value: "linux" });
    mocks.groupAlive.mockReturnValue(true);
    mocks.identity.mockReturnValue("hash-other");
    expect(canSignalJobTarget(grouped)).toBe(false);
    mocks.groupAlive.mockReturnValue(false);
    expect(canSignalJobTarget(grouped)).toBe(true);
  });

  it("stops cleanly on SIGTERM without escalating", async () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    mocks.groupAlive.mockReturnValueOnce(true).mockReturnValueOnce(false);
    mocks.alive.mockReturnValue(true);
    mocks.identity.mockReturnValue("hash-a");
    mocks.terminate.mockReturnValue("sent");
    expect(await stopTargetWithEscalation("j1", grouped, { graceMs: 0 }))
      .toEqual({ ok: true, signal: "SIGTERM" });
    expect(mocks.terminate).toHaveBeenCalledTimes(1);
    expect(mocks.terminate).toHaveBeenCalledWith(42, { signal: "SIGTERM", processGroupId: 42 });
  });

  it("accepts a zombie-only Linux group without reporting remains alive", async () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    mocks.groupAlive.mockReturnValue(true);
    mocks.alive.mockReturnValue(true);
    mocks.identity.mockReturnValue("hash-a");
    mocks.terminate.mockReturnValue("sent");
    mocks.onlyZombies.mockResolvedValue(true);
    expect(await stopTargetWithEscalation("j1", grouped, { graceMs: 0 }))
      .toEqual({ ok: true, signal: "SIGTERM" });
    expect(mocks.terminate).toHaveBeenCalledTimes(1);
  });

  it("escalates a verified group even after the leader exits, but refuses reused ungrouped PIDs", async () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    mocks.groupAlive.mockReturnValue(true);
    mocks.onlyZombies.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    mocks.alive.mockReturnValueOnce(true).mockReturnValueOnce(false);
    mocks.identity.mockReturnValue("hash-a");
    mocks.terminate.mockReturnValue("sent");
    expect(await stopTargetWithEscalation("j1", grouped, { graceMs: 0 }))
      .toEqual({ ok: true, signal: "SIGKILL" });
    expect(mocks.terminate).toHaveBeenLastCalledWith(42, { signal: "SIGKILL", processGroupId: 42 });

    vi.resetAllMocks();
    mocks.alive.mockReturnValue(true);
    mocks.identity.mockReturnValueOnce("hash-a").mockReturnValueOnce("hash-reused");
    mocks.terminate.mockReturnValue("sent");
    mocks.onlyZombies.mockResolvedValue(false);
    const refused = await stopTargetWithEscalation("j2", ungrouped, { graceMs: 0 });
    expect(refused).toEqual({
      ok: false,
      output: 'Refused to escalate job "j2": process identity changed before SIGKILL.',
    });
    expect(mocks.terminate).toHaveBeenCalledTimes(1);
  });

  it("honors escalate:false and treats concurrent exit during failed signal as gone", async () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    mocks.groupAlive.mockReturnValue(true);
    mocks.alive.mockReturnValue(true);
    mocks.identity.mockReturnValue("hash-a");
    mocks.terminate.mockReturnValue("sent");
    mocks.onlyZombies.mockResolvedValue(false);
    expect(await stopTargetWithEscalation("j3", grouped, { graceMs: 0, escalate: false }))
      .toEqual({ ok: false, output: 'Job "j3" remains alive after SIGTERM.' });
    expect(mocks.terminate).toHaveBeenCalledTimes(1);

    vi.resetAllMocks();
    mocks.groupAlive.mockReturnValueOnce(true).mockReturnValueOnce(false);
    mocks.alive.mockReturnValue(true);
    mocks.identity.mockReturnValue("hash-a");
    mocks.terminate.mockReturnValue("failed");
    expect(await stopTargetWithEscalation("j4", grouped, { graceMs: 0 }))
      .toEqual({ ok: true, signal: "SIGTERM" });
  });
});
