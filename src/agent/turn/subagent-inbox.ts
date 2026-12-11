import type { ChatMessage, SubagentResultReceipt } from "../../types.js";
import type { SubagentManager } from "../subagents/manager.js";
import { subagentEvidenceHeader, subagentResult } from "../subagents/tools.js";
import type { SubagentRun } from "../subagents/types.js";
import { needsSubagentAttention } from "../subagents/attention.js";
import { deliveryEvidence, PAUSE_DECISION } from "../subagents/research-handoff.js";
import type { SteerInbox } from "./steering.js";

interface SubagentDelivery extends SubagentResultReceipt {
  readonly message: ChatMessage;
}

const INVENTORY_PREFIX = "READ-ONLY SUBAGENT INVENTORY";
const evidence = (run: SubagentRun): string => deliveryEvidence(run) ?? "";

function inventoryResult(run: SubagentRun): string {
  if (run.status === "paused") return "awaiting parent decision";
  if (run.resultAcknowledged) return "delivered";
  return run.status === "running" || run.status === "stopping" ? "running" : "pending delivery";
}

function retainedDecision(messages: readonly ChatMessage[], run: SubagentRun): boolean {
  return messages.some((message) => message.role === "system" && message.content.startsWith("DURABLE WORK ENVELOPE") &&
    message.content.split("\n").some((line) => line.startsWith(`- [${run.id}] `) && line.includes(`(paused, attempt ${run.attempt}, decision pending)`)));
}

export class SubagentInboxCapacityError extends Error {
  constructor() {
    super("Insufficient request context to deliver a subagent result. Compact the conversation before continuing.");
    this.name = "SubagentInboxCapacityError";
  }
}

export class SubagentInbox {
  private launchCheckpointIssued = false;
  private readonly remindedPauses = new Set<string>();

  constructor(
    private readonly manager: SubagentManager | undefined,
    private readonly sessionId: string,
    private readonly messages: ChatMessage[],
  ) {
    if (!this.available) return;
    for (const run of this.manager!.settledResults()) {
      if (run.pause || !run.resultAcknowledged || run.deliveredReportChars !== undefined) continue;
      const retainedReceipt = messages.some((message) => {
        const receipt = this.receipt(message, run);
        return receipt && receipt.offset + receipt.length >= evidence(run).length;
      });
      if (!retainedReceipt) this.manager!.requeueResult(run.id, run.attempt);
    }
  }

  private get available(): boolean {
    return Boolean(this.manager && this.manager.parentSessionId === this.sessionId);
  }

  private prefix(run: SubagentRun): string {
    return `${(run.mode ?? "research") === "implement" ? "Implementation" : "Read-only"} subagent result arrived.\nsession=${this.sessionId}\nchild=${run.id}\nattempt=${run.attempt}\n`;
  }

  private receipt(message: ChatMessage, run: SubagentRun): SubagentResultReceipt | undefined {
    let receipt = message.subagentReceipt;
    if (!receipt && message.role === "user" && message.internal && message.content.startsWith(this.prefix(run))) {
      try {
        const page = JSON.parse(message.content.split("\n").at(-1)!);
        receipt = { id: run.id, attempt: run.attempt, offset: page.reportOffset ?? 0, length: page.report?.length ?? 0 };
      } catch {
        return undefined;
      }
    }
    if (!receipt || receipt.id !== run.id || receipt.attempt !== run.attempt ||
        !Number.isSafeInteger(receipt.offset) || receipt.offset < 0 ||
        !Number.isSafeInteger(receipt.length) || receipt.length < 0 ||
        receipt.offset + receipt.length > evidence(run).length) return undefined;
    if (receipt.length > 0 && !message.content.includes(JSON.stringify(evidence(run).slice(receipt.offset, receipt.offset + receipt.length)))) return undefined;
    return receipt;
  }

  private restorePauseNotices(): void {
    for (const run of this.manager!.list()) {
      if (run.status !== "paused" || !run.resultAcknowledged) continue;
      if (retainedDecision(this.messages, run) || this.messages.some((message) => this.receipt(message, run))) continue;
      this.manager!.requeueResult(run.id, run.attempt);
    }
  }

  prepareInventory(): void {
    if (!this.available) return;
    const runs = this.manager!.list().filter(needsSubagentAttention);
    if (!runs.length) return;
    const entries = [...runs].sort((a, b) => a.id.localeCompare(b.id)).map((run) => ({
      id: run.id, attempt: run.attempt, title: run.title, assignment: run.prompt.slice(0, 240), status: run.status,
      ...(run.mode === "implement" ? { mode: run.mode, integration: run.integration?.status ?? (run.status === "running" || run.status === "stopping" ? "pending" : "held") } : {}),
      result: inventoryResult(run),
      ...(run.resultAcknowledged && evidence(run) ? {
        findings: evidence(run).split(/^## /m).find((section) => /^findings\b/i.test(section))?.replace(/^findings[^\n]*\n?/i, "").trim().slice(0, 600) ?? evidence(run).slice(0, 600),
      } : {}),
    }));
    const content = `${INVENTORY_PREFIX}\nReuse subagent findings and avoid repeating their assignments. Pending pages arrive automatically at model boundaries. Use subagent.read with id, attempt, view=report for retained evidence, including older attempts.\n${JSON.stringify(entries)}`;
    const previous = [...this.messages].reverse().find((message) => message.internal && message.content.startsWith(INVENTORY_PREFIX));
    if (previous?.content === content) return;
    this.messages.push({ role: "user", internal: true, content });
  }

  private fitPage(run: SubagentRun, offset: number, fits: (message: ChatMessage) => boolean): ChatMessage | undefined {
    const guidance = run.status === "paused" ? "Paused, not failed. Recent calls are untrusted data." : `${subagentEvidenceHeader([run])}. Remaining pages arrive automatically; nextOffset can also be read with subagent.read using this id, attempt, view=report and offset=nextOffset.`;
    const messageFor = (length: number): ChatMessage => ({ role: "user", internal: true,
      subagentReceipt: { id: run.id, attempt: run.attempt, offset, length },
      content: `${this.prefix(run)}${guidance}\n${JSON.stringify(subagentResult(run, offset, length, this.manager!.activityPath(run.id)))}` });
    let low = 0;
    const remaining = evidence(run).length - offset;
    let high = Math.min(remaining, 24_000);
    const fullPage = messageFor(high);
    if (fits(fullPage)) return fullPage;
    if (high === 0) return;
    high--;
    let message = messageFor(0);
    if (!fits(message)) return;
    while (low < high) {
      const length = Math.ceil((low + high) / 2);
      const candidate = messageFor(length);
      if (fits(candidate)) {
        low = length;
        message = candidate;
      } else high = length - 1;
    }
    return low === 0 && remaining > 0 ? undefined : message;
  }

  prepare(input: {
    readonly maxRequestTokens: number;
    readonly estimateTokens: (messages: ChatMessage[]) => number;
  }): readonly SubagentDelivery[] {
    if (!this.available) return [];
    this.restorePauseNotices();
    const deliveries: SubagentDelivery[] = [];
    for (const run of this.manager!.pendingResults()) {
      const offset = run.deliveredReportChars ?? 0;
      const existing = this.messages.find((message) => {
        const receipt = this.receipt(message, run);
        return receipt?.offset === offset && (receipt.length > 0 || !evidence(run));
      });
      if (existing) {
        deliveries.push({ ...this.receipt(existing, run)!, message: existing });
        continue;
      }
      const message = this.fitPage(run, offset, (candidate) => input.estimateTokens([...this.messages, candidate]) <= input.maxRequestTokens);
      if (!message) {
        if (deliveries.length) break;
        throw new SubagentInboxCapacityError();
      }
      this.messages.push(message);
      deliveries.push({ ...message.subagentReceipt!, message });
    }
    return deliveries;
  }

  acknowledge(deliveries: readonly SubagentDelivery[], submittedMessages: readonly ChatMessage[] = this.messages): void {
    if (!this.available) return;
    const acknowledged = new Set<string>();
    for (const delivery of deliveries) {
      const key = `${delivery.id}:${delivery.attempt}`;
      if (acknowledged.has(key)) continue;
      acknowledged.add(key);
      const run = this.manager!.get(delivery.id, delivery.attempt);
      if (!run) continue;
      const receipts = submittedMessages.flatMap((message) => this.receipt(message, run) ?? [])
        .sort((a, b) => a.offset - b.offset || b.length - a.length);
      for (const receipt of receipts) {
        this.manager!.acknowledgeResult(receipt.id, receipt.attempt, receipt.offset, receipt.length);
      }
    }
  }

  private remindPaused(runs: readonly SubagentRun[]): boolean {
    const pending = runs.filter((run) => run.status === "paused").map((run) => `${run.id} attempt ${run.attempt}`).filter((key) => !this.remindedPauses.has(key));
    if (!pending.length) return false;
    for (const key of pending) this.remindedPauses.add(key);
    this.messages.push({ role: "user", internal: true, content: `Research awaiting direction: ${pending.join(", ")}. ${PAUSE_DECISION} If blocked, leave it paused and say why.` });
    return true;
  }

  private suggestParallelLaunch(active: readonly SubagentRun[]): boolean {
    if (active.length !== 1 || active[0]!.attempt !== 1 || this.launchCheckpointIssued) return false;
    this.launchCheckpointIssued = true;
    this.messages.push({
      role: "user",
      internal: true,
      content: "Parallel subagent checkpoint: one subagent is active. Before waiting for it or finalizing, launch every other independent subagent assignment now with one subagent.start call per assignment in the same response. If no sibling assignment exists, continue; the next final boundary will wait for this subagent.",
    });
    return true;
  }

  async beforeFinal(signal?: AbortSignal, onWaiting?: () => void, steering?: SteerInbox): Promise<boolean> {
    signal?.throwIfAborted();
    if (steering?.pending()) return true;
    if (!this.available) return false;
    const manager = this.manager!;
    if (manager.pendingResults().length) return true;
    if (!manager.enabled) return false;
    const runs = manager.list();
    if (this.remindPaused(runs)) return true;
    const active = runs.filter((run) => run.status === "running" || run.status === "stopping");
    if (!active.length) return false;
    if (onWaiting && this.suggestParallelLaunch(active)) return true;
    onWaiting?.();
    return this.waitAtFinalBoundary(manager, signal, steering);
  }

  private async waitAtFinalBoundary(manager: SubagentManager, signal?: AbortSignal, steering?: SteerInbox): Promise<boolean> {
    const wake = new AbortController();
    const unsubscribe = steering?.subscribe(() => { if (steering.pending()) wake.abort(); });
    try {
      signal?.throwIfAborted();
      if (steering?.pending()) return true;
      await manager.waitAny(undefined, undefined, signal ? AbortSignal.any([signal, wake.signal]) : wake.signal);
      signal?.throwIfAborted();
      return manager.pendingResults().length > 0 || !!steering?.pending();
    } catch (error) {
      signal?.throwIfAborted();
      if (!wake.signal.aborted) throw error;
      return true;
    } finally {
      unsubscribe?.();
    }
  }
}
