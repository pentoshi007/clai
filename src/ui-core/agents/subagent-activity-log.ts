import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { parseSubagentActivityHeader, unescapeSubagentActivityLine } from "../../agent/subagents/activity-framing.js";
import type { SubagentEvent } from "../../agent/subagents/types.js";

export interface LoggedSubagentEvent {
  readonly attempt: number;
  readonly kind: SubagentEvent["kind"];
  readonly text: string;
}

interface OpenRecord {
  readonly attempt: number;
  readonly sequence: number;
  readonly kind: SubagentEvent["kind"];
  readonly escaped: boolean;
  readonly lines: string[];
}

export class ActivityLogParser {
  private readonly events: LoggedSubagentEvent[] = [];
  private record: OpenRecord | undefined;
  private previousBlank = true;

  accept(line: string): void {
    const header = this.previousBlank ? parseSubagentActivityHeader(line) : undefined;
    if (header && (header.escaped || this.follows(header))) {
      this.close();
      this.record = { ...header, lines: [] };
    } else if (this.record) {
      this.record.lines.push(this.record.escaped ? unescapeSubagentActivityLine(line) : line);
    }
    this.previousBlank = line === "";
  }

  finish(): readonly LoggedSubagentEvent[] {
    this.close();
    return this.events;
  }

  private follows({ attempt, sequence }: { readonly attempt: number; readonly sequence: number }): boolean {
    const current = this.record;
    if (!current) return attempt > 0;
    return attempt > current.attempt || (attempt === current.attempt && sequence > current.sequence);
  }

  private close(): void {
    if (!this.record) return;
    const { attempt, kind, lines } = this.record;
    this.events.push({ attempt, kind, text: lines.join("\n").trimEnd() });
    this.record = undefined;
  }
}

export async function readSubagentActivityLog(path: string): Promise<readonly LoggedSubagentEvent[]> {
  const parser = new ActivityLogParser();
  const input = createReadStream(path, { encoding: "utf8" });
  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) parser.accept(line);
  } catch {
  } finally {
    input.destroy();
  }
  return parser.finish();
}
