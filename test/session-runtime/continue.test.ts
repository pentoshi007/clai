import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeView } from "../../src/session-runtime/types.js";
import type { HistoryRecord, HistorySummary } from "../../src/store/history.js";
import { historySummary } from "../../src/store/history-index.js";
import { latestDirectorySession } from "../../src/ui-core/bootstrap/continue-session.js";

const getSession = vi.hoisted(() => vi.fn<(id: string) => Promise<HistoryRecord | undefined>>());
vi.mock("../../src/store/history.js", () => ({ getSession }));

const cwd = process.cwd();
const elsewhere = join(cwd, "src");
const earlier = "2026-02-01T10:00:00.000Z";
const recent = "2026-02-01T10:02:00.000Z";
const now = "2026-02-01T10:03:00.000Z";
const conversation: HistoryRecord = {
  id: "saved", createdAt: earlier, updatedAt: recent, cwd,
  messages: [{ role: "user", content: "local work" }],
};
const saved = historySummary(conversation);
const previous: HistorySummary = { ...saved, id: "live", updatedAt: earlier };
const live: RuntimeView = {
  sessionId: previous.id, cwd, startedAt: earlier, updatedAt: now, phase: "running", busy: false, attached: true,
};

beforeEach(() => {
  getSession.mockReset().mockResolvedValue(conversation);
});

describe("directory continuation across live and saved sessions", () => {
  it.each([true, false])("ignores a blank runtime (attached: %s) in favor of saved work", async (attached) => {
    const result = await latestDirectorySession([saved], [{ ...live, empty: true, attached }]);
    expect(result?.record).toBe(conversation);
  });

  it("keeps looking for live work past empty, unavailable and foreign sessions", async () => {
    const result = await latestDirectorySession([], [
      { ...live, sessionId: "blank", empty: true },
      { ...live, sessionId: "closing", phase: "stopping" },
      { ...live, sessionId: "foreign", cwd: elsewhere },
      { ...live, cwd: `${cwd}/`, updatedAt: earlier },
    ]);
    expect(result?.id).toBe(live.sessionId);
    expect(getSession).not.toHaveBeenCalled();
  });

  it("starts fresh when there are only blank or foreign sessions", async () => {
    const result = await latestDirectorySession([{ ...saved, cwd: elsewhere }], [
      { ...live, sessionId: "blank", empty: true },
      { ...live, cwd: elsewhere },
    ]);
    expect(result).toBeUndefined();
    expect(getSession).not.toHaveBeenCalled();
  });

  it("never reattaches through a saved id belonging to a runtime in another folder", async () => {
    const result = await latestDirectorySession([saved], [{ ...live, sessionId: saved.id, cwd: elsewhere }]);
    expect(result).toBeUndefined();
    expect(getSession).not.toHaveBeenCalled();
  });

  it("does not treat attaching to an older idle conversation as new work", async () => {
    const result = await latestDirectorySession([saved, previous], [live]);
    expect(result?.record).toBe(conversation);
    expect(getSession).toHaveBeenCalledExactlyOnceWith(saved.id);
  });

  it("prefers newer saved work over stale live-only state", async () => {
    const result = await latestDirectorySession([saved], [{ ...live, updatedAt: earlier }]);
    expect(result?.record).toBe(conversation);
  });

  it.each([
    { name: "unsaved", runtime: live, summaries: [saved] },
    { name: "in flight", runtime: { ...live, busy: true }, summaries: [saved, previous] },
    { name: "already saved", runtime: live, summaries: [{ ...previous, updatedAt: now }, saved] },
  ])("reattaches to the newest live work ($name) without loading a second copy", async ({ runtime, summaries }) => {
    const result = await latestDirectorySession(summaries, [runtime]);
    expect(result?.id).toBe(runtime.sessionId);
    expect(getSession).not.toHaveBeenCalled();
  });
});
