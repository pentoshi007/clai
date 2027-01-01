import { describe, expect, it, vi } from "vitest";

const history = vi.hoisted(() => ({ listSessionSummaries: vi.fn(), getSession: vi.fn() }));
vi.mock("../../src/store/history.js", async (original) => ({
  ...(await original<typeof import("../../src/store/history.js")>()),
  ...history,
}));

import { resolveResumeOption, resolveResumeTarget } from "../../src/ui-core/bootstrap/session-resume.js";

describe("resume options", () => {
  it("resumes the latest session globally without an id and preserves explicit id selection", () => {
    expect(resolveResumeOption({ resume: true })).toEqual({ kind: "latest", scope: "global" });
    expect(resolveResumeOption({ resume: "  abc  ", continue: true })).toEqual({ kind: "id", id: "abc" });
    expect(resolveResumeOption({ continue: true })).toEqual({ kind: "latest" });
    expect(resolveResumeOption({})).toBeUndefined();
  });

  it("selects the most recent saved session across directories for bare resume", async () => {
    const entries = [{ id: "newest", cwd: "/elsewhere" }, { id: "here", cwd: process.cwd() }];
    history.listSessionSummaries.mockResolvedValue(entries.map((entry) => ({ ...entry, messageCount: 1, itemCount: 1 })));
    history.getSession.mockImplementation(async (id: string) => ({
      ...entries.find((entry) => entry.id === id), messages: [{ role: "user", content: "hello" }],
    }));
    expect((await resolveResumeTarget({ kind: "latest", scope: "global" })).record?.id).toBe("newest");
    expect((await resolveResumeTarget({ kind: "latest" })).record?.id).toBe("here");
  });

  it("finds local work beyond the first 500 global saves and skips stale entries", async () => {
    const cwd = process.cwd();
    const local = { cwd, messageCount: 1, itemCount: 1 };
    const entries = [
      ...Array.from({ length: 500 }, (_, i) => ({ ...local, id: `foreign-${i}`, cwd: `${cwd}/other` })),
      ...["unreadable", "missing", "moved", "here"].map((id) => ({ ...local, id })),
    ];
    history.listSessionSummaries.mockImplementation(async (limit: number) => entries.slice(0, limit || undefined));
    history.getSession.mockClear().mockImplementation(async (id: string) => {
      if (id === "unreadable") throw new Error("read failed");
      if (id === "missing") return undefined;
      return { id, cwd: id === "moved" ? `${cwd}/other` : cwd, messages: [{ role: "user", content: id }] };
    });
    expect((await resolveResumeTarget({ kind: "latest" })).record?.id).toBe("here");
    expect(history.getSession.mock.calls.flat()).toEqual(["unreadable", "missing", "moved", "here"]);
  });

  it("reports empty history without mutating or discarding session data", async () => {
    history.listSessionSummaries.mockResolvedValue([]);
    history.getSession.mockClear();
    expect(await resolveResumeTarget({ kind: "latest", scope: "global" })).toEqual({ record: undefined, error: "no saved sessions yet" });
    expect(history.getSession).not.toHaveBeenCalled();
  });
});
