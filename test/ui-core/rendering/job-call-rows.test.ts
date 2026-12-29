import { describe, expect, it } from "vitest";
import { jobCallCard } from "../../../src/ui-core/rendering/job-call-rows.js";
import { subagentCallRowText } from "../../../src/ui-core/rendering/subagent-call-rows.js";

function cardOf(
  name: string,
  output: string,
  overrides: { status?: "ok" | "running" | "failed" | "blocked"; argsDisplay?: string; summary?: string } = {},
) {
  const card = jobCallCard({
    name,
    argsDisplay: overrides.argsDisplay ?? "",
    status: overrides.status ?? "ok",
    summary: overrides.summary,
  }, output);
  if (!card) return undefined;
  return {
    title: card.title,
    rows: card.rows.map((row) => ({ label: row.label, text: subagentCallRowText(row) })),
  };
}

describe("jobCallCard", () => {
  it("renders compact Started rows for background and responder shell.exec launches", () => {
    const bg = [
      "OS process launch confirmed: id=a1b2c3d4 (canonical job ID) pid=4210",
      "Name: api dev server",
      "Command: npm run dev",
      "Artifact: /tmp/bg.log",
      "OS launch does not prove application readiness.",
    ].join("\n");
    expect(cardOf("shell.exec", bg)).toEqual({
      title: "Started",
      rows: [
        { label: "job", text: "a1b2c3d4 · background job · running" },
        { label: "name", text: "api dev server" },
        { label: "pid", text: "4210" },
      ],
    });

    const responder = [
      "OS process launch confirmed: id=deadbeef (canonical job ID) pid=9911",
      "Name: Canonical regression suite",
      "Command: npm run test:deterministic",
      "Artifact: /tmp/det.log",
      "Responder owns completion tracking for this self-completing job.",
    ].join("\n");
    expect(cardOf("shell.exec", responder)).toEqual({
      title: "Started",
      rows: [
        { label: "job", text: "deadbeef · responder job · running" },
        { label: "name", text: "Canonical regression suite" },
        { label: "pid", text: "9911" },
      ],
    });
  });

  it("renders compact Moved rows for timeout and manual promotions", () => {
    const timeout = [
      "Command did not finish within 1000 ms in the foreground. Running command moved to Responder without restarting: id=f00dbabe (canonical job ID) pid=777",
      "Name: Build checks",
      "Command: npm run build",
      "Artifact: /tmp/build.log",
      "Responder owns completion tracking for this self-completing job.",
    ].join("\n");
    expect(cardOf("shell.exec", timeout)).toEqual({
      title: "Moved",
      rows: [
        { label: "job", text: "f00dbabe · responder job · running" },
        { label: "name", text: "Build checks" },
        { label: "pid", text: "777" },
        { label: "note", text: "timed out after 1000 ms" },
      ],
    });

    const manual = timeout.replace("Command did not finish within 1000 ms in the foreground. ", "").replace(/^Name:.*\n/m, "");
    expect(cardOf("shell.exec", manual)).toEqual({
      title: "Moved",
      rows: [
        { label: "job", text: "f00dbabe · responder job · running" },
        { label: "pid", text: "777" },
        { label: "note", text: "moved from foreground" },
      ],
    });
  });

  it("compacts stop, wait, jobs, blocked tail, and job.read receipts while leaving normal logs and failures alone", () => {
    expect(cardOf("shell.stop", 'Job "abc12345" stopped and termination verified (SIGTERM).')).toEqual({
      title: undefined,
      rows: [{ label: "job", text: "abc12345 · stopped · SIGTERM" }],
    });
    expect(cardOf("shell.wait", "[abc12345] exited exit=0 elapsed=2.4s\n$ echo hi\nhi")).toEqual({
      title: undefined,
      rows: [{ label: "job", text: "abc12345 · exited · exit 0 · 2.4s" }],
    });
    expect(cardOf("shell.wait", "[abc12345] still running after waiting 30s. exit=? health=alive elapsed=30s")).toEqual({
      title: undefined,
      rows: [{ label: "job", text: "abc12345 · running · after 30s" }],
    });
    expect(cardOf("shell.jobs", [
      "Session background jobs (2 total, session s1):",
      "[a1] running health=alive exit=? responder=running 12s  npm run test",
      "[a2] exited health=terminal exit=0 4s  echo ok",
    ].join("\n"))).toEqual({
      title: undefined,
      rows: [
        { label: "job 1/2", text: "a1 · responder job · running · 12s" },
        { label: "job 2/2", text: "a2 · background job · exited · exit 0 · 4s" },
      ],
    });
    expect(cardOf("shell.jobs", "shell.jobs was not dispatched because Responder owns the running jobs.")).toEqual({
      title: undefined,
      rows: [{ label: "jobs", text: "responder owned" }],
    });
    expect(cardOf("shell.tail", "shell.tail was not dispatched because Responder owns job a1.")).toEqual({
      title: undefined,
      rows: [{ label: "job", text: "a1 · responder job · skipped" }],
    });
    expect(cardOf("job.read", "Responder job a1 (completion:xyz) marked delivered and read after model analysis.", {
      argsDisplay: JSON.stringify({ jobId: "a1", summary: "Suite passed with exit 0." }),
    })).toEqual({
      title: undefined,
      rows: [
        { label: "job", text: "a1 · responder job · read" },
        { label: "summary", text: "Suite passed with exit 0." },
      ],
    });
    expect(cardOf("shell.tail", "[a1] running\nline 1\nline 2")).toBeUndefined();
    expect(cardOf("shell.exec", "hello world")).toBeUndefined();
    expect(cardOf("shell.exec", "OS process launch confirmed: id=a1 pid=1", { status: "failed" })).toBeUndefined();
    expect(cardOf("shell.wait", "[a1] failed exit=1 elapsed=2s", { status: "failed" })).toBeUndefined();
  });
});
