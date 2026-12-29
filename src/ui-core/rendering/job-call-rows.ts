import type { ToolItem } from "../state/transcript-types.js";
import type { SubagentCallRow, SubagentCallSegment, SubagentCallTone } from "./subagent-call-rows.js";
import { sanitizeDisplayText } from "./sanitize-display.js";
import { graphemeSlice } from "./text-width.js";

export interface JobCallCard {
  readonly title?: string | undefined;
  readonly rows: readonly SubagentCallRow[];
}

const MAX_TEXT = 240;
const MAX_LIST_ROWS = 4;
const LAUNCH_RE = /^(?:Command did not finish within (\d+) ms in the foreground\. )?(OS process launch confirmed|Running command moved to Responder without restarting): id=([a-z0-9-]+)[^\n]*?\bpid=([^\s]+)/i;
const NAME_RE = /^Name:\s*(.+)$/m;
const JOB_LIST_LINE_RE = /^\[([^\]]+)\]\s+(\S+)(?:\s+health=(\S+))?(?:\s+exit=(\S+))?(?:\s+responder=(\S+))?\s+(\S+)/;

function flat(value: string): string {
  const text = sanitizeDisplayText(value).replace(/\s+/g, " ").trim();
  return text.length > MAX_TEXT ? `${graphemeSlice(text, 0, MAX_TEXT - 1)}…` : text;
}

const OK_STATUSES = new Set(["exited", "completed", "stopped", "read"]);
const ACTIVE_STATUSES = new Set(["running", "stopping", "starting"]);
const FAILED_STATUSES = new Set(["failed", "killed", "lost"]);

function statusTone(status: string): SubagentCallTone {
  if (OK_STATUSES.has(status)) return "ok";
  if (ACTIVE_STATUSES.has(status)) return "active";
  if (FAILED_STATUSES.has(status)) return "failed";
  return "meta";
}

function launchCard(text: string): JobCallCard | undefined {
  const match = LAUNCH_RE.exec(text);
  if (!match) return undefined;
  const [, timeoutMs, headline, id, pid] = match;
  const promoted = headline!.startsWith("Running command moved");
  const kind = /Responder owns completion tracking/i.test(text) ? "responder job" : "background job";
  const rows: SubagentCallRow[] = [{
    label: "job",
    segments: [
      { text: id!, tone: "id" },
      { text: kind, tone: "meta" },
      { text: "running", tone: "active" },
    ],
  }];
  const name = flat(NAME_RE.exec(text)?.[1] ?? "");
  if (name) rows.push({ label: "name", segments: [{ text: name, tone: "title" }] });
  if (pid && pid !== "?") rows.push({ label: "pid", segments: [{ text: pid, tone: "meta" }] });
  if (timeoutMs) rows.push({ label: "note", segments: [{ text: `timed out after ${timeoutMs} ms`, tone: "meta" }] });
  else if (promoted) rows.push({ label: "note", segments: [{ text: "moved from foreground", tone: "meta" }] });
  return { title: promoted ? "Moved" : "Started", rows };
}

function stopCard(text: string): JobCallCard | undefined {
  const stopped = /^Job "([^"]+)" stopped and termination verified \(([^)]+)\)\./.exec(text);
  if (stopped) {
    return {
      rows: [{
        label: "job",
        segments: [
          { text: stopped[1]!, tone: "id" },
          { text: "stopped", tone: "ok" },
          { text: stopped[2]!, tone: "meta" },
        ],
      }],
    };
  }
  const done = /^Job "([^"]+)" completed while stop was requested\./.exec(text);
  if (!done) return undefined;
  return { rows: [{ label: "job", segments: [{ text: done[1]!, tone: "id" }, { text: "completed", tone: "ok" }] }] };
}

function waitCard(text: string): JobCallCard | undefined {
  const waiting = /^\[([^\]]+)\]\s+still\s+(\S+)\s+after waiting\s+([^.]+)\./.exec(text);
  if (waiting) {
    return {
      rows: [{
        label: "job",
        segments: [
          { text: waiting[1]!, tone: "id" },
          { text: waiting[2]!, tone: statusTone(waiting[2]!) },
          { text: `after ${waiting[3]!}`, tone: "meta" },
        ],
      }],
    };
  }
  const finished = /^\[([^\]]+)\]\s+(\S+)\s+exit=(\S+)\s+elapsed=(\S+)/.exec(text);
  if (!finished) return undefined;
  const segments: SubagentCallSegment[] = [
    { text: finished[1]!, tone: "id" },
    { text: finished[2]!, tone: statusTone(finished[2]!) },
  ];
  if (finished[3] !== "?") segments.push({ text: `exit ${finished[3]!}`, tone: "meta" });
  segments.push({ text: finished[4]!, tone: "meta" });
  return { rows: [{ label: "job", segments }] };
}

function jobsListCard(text: string): JobCallCard | undefined {
  if (/shell\.jobs was not dispatched because Responder owns/i.test(text)) {
    return { rows: [{ label: "jobs", segments: [{ text: "responder owned", tone: "meta" }] }] };
  }
  if (!/^(?:Session b|B)ackground jobs \(\d+ total/i.test(text)) return undefined;
  const entries = text.split(/\r?\n/).flatMap((line) => {
    const match = JOB_LIST_LINE_RE.exec(line);
    return match ? [match] : [];
  });
  if (!entries.length) return { rows: [{ label: "jobs", segments: [{ text: "none", tone: "meta" }] }] };
  const rows: SubagentCallRow[] = entries.slice(0, MAX_LIST_ROWS).map((match, index) => {
    const [, id, status, , exitCode, responder, elapsed] = match;
    const segments: SubagentCallSegment[] = [
      { text: id!, tone: "id" },
      { text: responder ? "responder job" : "background job", tone: "meta" },
      { text: status!, tone: statusTone(status!) },
    ];
    if (exitCode && exitCode !== "?") segments.push({ text: `exit ${exitCode}`, tone: "meta" });
    segments.push({ text: elapsed!, tone: "meta" });
    return { label: entries.length === 1 ? "job" : `job ${index + 1}/${entries.length}`, segments };
  });
  const omitted = entries.length - MAX_LIST_ROWS;
  if (omitted > 0) rows.push({ label: "more", segments: [{ text: `${omitted} jobs`, tone: "meta" }] });
  return { rows };
}

function readSummary(argsDisplay: string): string {
  const raw = argsDisplay.trim();
  if (!raw.startsWith("{")) return "";
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && "summary" in parsed && typeof parsed.summary === "string") {
      return flat(parsed.summary);
    }
  } catch {}
  return "";
}

function readJobCard(text: string, argsDisplay: string): JobCallCard | undefined {
  const match = /^Responder job (\S+) \([^)]+\) marked delivered and read/.exec(text);
  if (!match) return undefined;
  const rows: SubagentCallRow[] = [{
    label: "job",
    segments: [
      { text: match[1]!, tone: "id" },
      { text: "responder job", tone: "meta" },
      { text: "read", tone: "ok" },
    ],
  }];
  const summary = readSummary(argsDisplay);
  if (summary) rows.push({ label: "summary", segments: [{ text: summary, tone: "title" }] });
  return { rows };
}

function tailBlockedCard(text: string): JobCallCard | undefined {
  const match = /^shell\.tail was not dispatched because Responder owns job (\S+)\./i.exec(text);
  if (!match) return undefined;
  return {
    rows: [{
      label: "job",
      segments: [
        { text: match[1]!, tone: "id" },
        { text: "responder job", tone: "meta" },
        { text: "skipped", tone: "meta" },
      ],
    }],
  };
}

function buildJobCard(name: string, text: string, argsDisplay: string): JobCallCard | undefined {
  if (name === "shell.exec") return launchCard(text);
  if (name === "shell.stop") return stopCard(text);
  if (name === "shell.wait") return waitCard(text);
  if (name === "shell.jobs") return jobsListCard(text);
  if (name === "shell.tail") return tailBlockedCard(text);
  if (name === "job.read") return readJobCard(text, argsDisplay);
  return undefined;
}

export function jobCallCard(
  item: Pick<ToolItem, "name" | "argsDisplay" | "status" | "summary">,
  output: string,
): JobCallCard | undefined {
  if (item.status === "failed" || item.status === "blocked") return undefined;
  const text = (output.trim() ? output : (item.summary ?? "")).trim();
  if (!text) return undefined;
  return buildJobCard(item.name, text, item.argsDisplay);
}
