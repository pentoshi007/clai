import { createHash } from "node:crypto";
import type { ToolCall, ToolResult } from "../../types.js";
import { isImplementMutation } from "./implement-tools.js";
import { boundedOutput } from "./read-only-tools.js";
import type { SubagentCheckpoint } from "./types.js";

const MEMORY = 128;
const CHECK = "check:";
const EDIT = "edit:";

export class RepeatGuard {
  private readonly seen: Map<string, number>;

  constructor(saved?: SubagentCheckpoint["repeatedEvidence"]) {
    this.seen = new Map(saved);
  }

  record(call: ToolCall, result: ToolResult): number {
    const edit = isImplementMutation(call.name);
    const digest = createHash("sha256").update(JSON.stringify([call.name, call.args, boundedOutput(result.output)])).digest("hex");
    const key = `${edit ? EDIT : CHECK}${digest}`;
    const repeats = (this.seen.get(key) ?? 0) + 1;
    if (edit && result.ok && repeats === 1) this.forgetChecks();
    this.seen.set(key, repeats);
    if (this.seen.size > MEMORY) this.seen.delete(this.seen.keys().next().value!);
    return repeats;
  }

  forget(): void {
    this.seen.clear();
  }

  checkpoint(): [string, number][] {
    return [...this.seen];
  }

  private forgetChecks(): void {
    for (const key of this.seen.keys()) {
      if (key.startsWith(CHECK)) this.seen.delete(key);
    }
  }
}
