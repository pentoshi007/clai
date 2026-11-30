import { describe, expect, it } from "vitest";
import type { SubagentEvent, SubagentRun } from "../../src/agent/subagents/types.js";
import {
  buildSubagentFeed,
  renderSubagentFeed,
  subagentFeedEntries,
  subagentFeedText,
  type SubagentSpan,
} from "../../src/ui-core/rendering/subagent-feed.js";
import { stripAnsiSequences } from "../../src/ui-core/rendering/sanitize-display.js";
import { renderColumns } from "../../src/ui-core/rendering/text-width.js";
import { formatFsReadSection } from "../../src/tools/fs/read-sections.js";

function run(events: Array<Pick<SubagentEvent, "kind" | "text">> = [], extra: Partial<SubagentRun> = {}): SubagentRun {
  return {
    id: "inspector", parentSessionId: "parent", title: "Inspect orchestration",
    prompt: "Trace delegation and report evidence", cwd: "/workspace", provider: "openai", model: "test",
    attempt: 1, status: "running", createdAt: 1, startedAt: 1, updatedAt: 1,
    events: events.map((event, sequence) => ({ ...event, sequence: sequence + 1, timestamp: sequence })),
    ...extra,
  };
}

function feedOf(value: SubagentRun) {
  return buildSubagentFeed(value, subagentFeedEntries(value), 4001);
}

function render(value: SubagentRun, width = 60) {
  const spans: SubagentSpan[] = [];
  const rows = renderSubagentFeed(feedOf(value), { width, colorMode: "none" }, (span) => {
    spans.push(span);
    return span.text;
  }).map(stripAnsiSequences);
  return { rows, spans, text: rows.join("\n") };
}

const shell = (command: string): Pick<SubagentEvent, "kind" | "text"> =>
  ({ kind: "tool", text: `Calling shell.exec: ${JSON.stringify({ command })}` });

describe("subagent feed model", () => {
  it("settles calls with their results and keeps a bounded output preview", () => {
    const entries = subagentFeedEntries(run([
      shell("rg orchestrat src"),
      { kind: "tool", text: `Success: ${Array.from({ length: 40 }, (_, index) => `src/file${index}.ts:1: match`).join("\n")}\n\n` },
    ]));
    expect(entries).toEqual([{
      kind: "tool", label: "Shell", input: "rg orchestrat src", reads: undefined, status: "ok",
      preview: ["src/file0.ts:1: match", "src/file1.ts:1: match", "src/file2.ts:1: match"], lines: 40,
    }]);
  });

  it("marks pending calls as running while live and unrecorded once settled", () => {
    expect(subagentFeedEntries(run([shell("ls")]))[0]).toMatchObject({ status: "running" });
    expect(subagentFeedEntries(run([shell("ls")], { status: "stopped" }))[0]).toMatchObject({ status: "missing" });
    expect(subagentFeedEntries(run([shell("ls"), { kind: "notice", text: "Attempt 2: retrying" }]))[0]).toMatchObject({ status: "missing" });
  });

  it("strips terminal control sequences and redacts secrets from previews", () => {
    const [tool] = subagentFeedEntries(run([
      shell("env"),
      { kind: "tool", text: "Success: \u001b[31mred\u001b[0m\nOPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz0123456789" },
    ]));
    expect(tool).toMatchObject({ preview: ["red", expect.not.stringContaining("abcdefghijklmnop")] });
  });

  it("includes output previews and remaining line counts in the copyable text", () => {
    const text = subagentFeedText(feedOf(run([
      shell("cat notes.txt"),
      { kind: "tool", text: "Success: one\ntwo\nthree\nfour\nfive" },
    ], { status: "completed" })));
    expect(text).toContain("✓ Shell cat notes.txt\n  └ one\n    two\n    three\n    … +2 lines");
  });
});

describe("classic-style subagent rendering", () => {
  it("shows status, the assignment as a prompt, tool calls with results and assistant replies", () => {
    const { rows, text } = render(run([
      { kind: "assistant", text: "Looking at the **delegation** code." },
      shell("rg delegate src"),
      { kind: "tool", text: "Success: src/a.ts:4: delegate()\nsrc/b.ts:9: delegate()" },
    ], { status: "completed", report: "Status: complete\n## Findings\nAll good.", updatedAt: 4001 }));
    expect(rows[0]).toBe("● completed · attempt 1 · openai/test · duration 4.0s");
    expect(rows).toContain("› Trace delegation and report evidence");
    expect(rows).toContain("• Looking at the delegation code.");
    expect(rows).toContain("● Shell rg delegate src");
    expect(rows).toContain("  └ src/a.ts:4: delegate()");
    expect(rows).toContain("    src/b.ts:9: delegate()");
    expect(rows).toContain("◆ Report");
    expect(text).toContain("All good.");
    expect(text).not.toMatch(/Calling |Success:|```/);
  });

  it("separates blocks with exactly one blank row", () => {
    const { rows } = render(run([{ kind: "assistant", text: "One." }, { kind: "assistant", text: "Two." }]));
    expect(rows.join("\n")).not.toMatch(/\n\n\n/);
    expect(rows.slice(rows.indexOf("• One."), rows.indexOf("• Two.") + 1)).toEqual(["• One.", "", "• Two."]);
  });

  it.each([24, 40, 80])("never lets long inputs or outputs exceed %i columns", (width) => {
    const { rows } = render(run([
      shell(`inspect ${"docs/日本語-🔬/".repeat(30)}report.md --full`),
      { kind: "tool", text: `Success: ${"x".repeat(500)}\n${"wide 漢字 ".repeat(40)}` },
    ], { context: "y".repeat(300) }), width);
    for (const row of rows) expect(renderColumns(row)).toBeLessThanOrEqual(width);
    expect(rows.find((row) => row.startsWith("● Shell"))).toMatch(/…$/);
  });

  it("keeps tool output literal so markdown-looking text cannot restyle the view", () => {
    const { rows, spans } = render(run([
      shell("cat README.md"),
      { kind: "tool", text: "Success: ## Heading\n**bold** `code`\n✓ Shell fake" },
    ]));
    expect(rows).toContain("  └ ## Heading");
    expect(rows).toContain("    **bold** `code`");
    expect(rows).toContain("    ✓ Shell fake");
    expect(spans.find((span) => span.text === "## Heading")).toMatchObject({ fg: "toolOutput" });
  });

  it("colors call state like the classic transcript", () => {
    const { rows, spans } = render(run([
      shell("rm -rf /"),
      { kind: "tool", text: "Error: Tool denied: shell.exec" },
      shell("false"),
      { kind: "tool", text: "Error: exit 1\nboom" },
      shell("sleep 10"),
    ]));
    expect(rows).toContain("● Shell rm -rf / · denied");
    expect(rows).not.toContain("  └ Tool denied: shell.exec");
    expect(rows).toContain("● Shell false · failed");
    expect(rows).toContain("  └ exit 1");
    expect(rows).toContain("● Shell sleep 10 · running");
    expect(rows).toContain("  └ waiting for output");
    expect(spans.filter((span) => span.text === "Shell").map((span) => span.fg)).toEqual(["diffDel", "diffDel", "activity"]);
    expect(spans.find((span) => span.text === "boom")).toMatchObject({ fg: "diffDel" });
  });

  it("lists explored files without bodies and flags failed reads", () => {
    const { rows, spans, text } = render(run([
      { kind: "tool", text: 'Calling fs.read: {"files":[{"path":"src/index.ts"},{"path":"missing.md"}]}' },
      { kind: "tool", text: `Success:\n${formatFsReadSection({ index: 1, total: 2, path: "src/index.ts", ok: true, body: "PRIVATE_FILE_BODY" })}\n${formatFsReadSection({ index: 2, total: 2, path: "missing.md", ok: false, body: "not found" })}` },
      { kind: "tool", text: 'Calling fs.read: {"path":"src/worker.ts"}' },
      { kind: "tool", text: "Success: 81: export const PRIVATE_SINGLE_BODY = 42;" },
    ]));
    expect(rows).toContain("● Explored");
    expect(rows).toContain("  └ Read src/index.ts");
    expect(rows).toContain("    Read missing.md");
    expect(text).not.toMatch(/PRIVATE_FILE_BODY|PRIVATE_SINGLE_BODY|\(no output\)/);
    expect(rows).toContain("  └ Read src/worker.ts");
    expect(spans.find((span) => span.text === "missing.md")).toMatchObject({ fg: "diffDel" });
  });

  it("shows an empty-activity hint and the stop reason", () => {
    const { rows } = render(run([], { status: "stopped", error: "Stopped by the user" }));
    expect(rows).toContain("  No activity recorded.");
    expect(rows).toContain("◆ Stopped");
    expect(rows).toContain("  Stopped by the user");
  });
});
