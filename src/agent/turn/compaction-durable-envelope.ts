import type { ChatMessage } from "../../types.js";
import type { OutcomeEnvelope } from "../outcomes.js";
import type { SessionPlan } from "../../store/plan.js";
import type { SubagentRun } from "../subagents/types.js";
import type { SubagentManager } from "../subagents/manager.js";
import { deliveryEvidence, pauseDescription } from "../subagents/handoff.js";
import { isLiveSubagentRun, needsSubagentAttention } from "../subagents/attention.js";
import {
  buildDurableEnvelope,
  isDurableEnvelopeContent,
  type DurableEnvelopeInput,
  type EnvelopeJobState,
  type EnvelopeOrchestrationState,
  type EnvelopeSubagentState,
  type ResultConclusion,
  type WorkLedger,
} from "../durable-envelope.js";
import { collectUserCredentials } from "../context/user-credentials.js";
import {
  isResponderResultLedgerMessage,
  parseResponderLedgerLine,
} from "../responder-context.js";

export interface CompactionEnvelopeJob {
  readonly id: string;
  readonly status: string;
  readonly command: string;
  readonly commandDisplay: string;
  readonly name?: string | undefined;
  readonly taskId?: string | undefined;
  readonly stdoutArtifact?: string | undefined;
  readonly exitCode?: number | undefined;
  readonly responder?: boolean | undefined;
}

export interface CompactionEnvelopeNotification {
  readonly id: string;
  readonly jobId: string;
}

export interface CompactionDurableEnvelopePorts {
  readonly messages: readonly ChatMessage[];
  readonly outcome?: OutcomeEnvelope | undefined;
  readonly ledger?: WorkLedger | undefined;
  readonly loadPlan: () => Promise<SessionPlan | undefined>;
  readonly getProjectRoot: () => string | undefined;
  readonly detectPackageManager: (root: string) => string | undefined;
  readonly getPendingNotifications: () => readonly CompactionEnvelopeNotification[];
  readonly getRunningJobs: () => readonly CompactionEnvelopeJob[];
  readonly getRecentJobs: () => readonly CompactionEnvelopeJob[];
  readonly getSubagents: () => readonly SubagentRun[];
  readonly getOrchestration?: (() => EnvelopeOrchestrationState | undefined) | undefined;
}

interface ConsumedResults {
  readonly notifications: readonly string[];
  readonly jobs: readonly string[];
  readonly conclusions: readonly ResultConclusion[];
}

const consumedResults = (messages: readonly ChatMessage[]): ConsumedResults => {
  const notifications = new Set<string>();
  const jobs = new Set<string>();
  const conclusions = new Map<string, string>();
  for (const message of messages) {
    if (!isResponderResultLedgerMessage(message)) continue;
    for (const line of message.content.split("\n")) {
      const { notificationId, jobId, digest } = parseResponderLedgerLine(line);
      if (!notificationId) continue;
      notifications.add(notificationId);
      if (!jobId) continue;
      jobs.add(jobId);
      if (digest) conclusions.set(jobId, digest);
      else conclusions.delete(jobId);
    }
  }
  return {
    notifications: [...notifications],
    jobs: [...jobs],
    conclusions: [...conclusions].map(([jobId, conclusion]) => ({ jobId, conclusion })),
  };
};

const envelopeJob = (job: CompactionEnvelopeJob): EnvelopeJobState => ({
  id: job.id,
  status: job.status,
  command: job.commandDisplay || job.command,
  ...(job.name ? { name: job.name } : {}),
  ...(job.taskId ? { taskId: job.taskId } : {}),
  ...(job.stdoutArtifact ? { artifact: job.stdoutArtifact } : {}),
  ...(typeof job.exitCode === "number" ? { exitCode: job.exitCode } : {}),
  ...(job.responder ? { responder: true } : {}),
});

const collectJobs = (
  ports: CompactionDurableEnvelopePorts,
): {
  liveJobs: EnvelopeJobState[];
  finishedJobs: EnvelopeJobState[];
} => {
  const liveJobs = ports.getRunningJobs().map(envelopeJob);
  const liveIds = new Set(liveJobs.map((job) => job.id));
  const finishedJobs = ports
    .getRecentJobs()
    .filter((job) => !liveIds.has(job.id))
    .map(envelopeJob);
  return { liveJobs, finishedJobs };
};

const findingsDigest = (report: string | undefined): string | undefined => {
  if (!report?.trim()) return undefined;
  const findings = report.split(/^## /m).find((section) => /^findings\b/i.test(section));
  const body = (findings
    ? findings.replace(/^findings[^\n]*\n?/i, "")
    : report.replace(/^\s*Status:[^\n]*\n?/i, ""))
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  return body || undefined;
};

const subagentResult = (run: SubagentRun): EnvelopeSubagentState["result"] => {
  if (run.status === "running" || run.status === "stopping") return "running";
  if (run.status === "paused") return "decision";
  if (!deliveryEvidence(run)) return "none";
  return run.resultAcknowledged ? "read" : "unread";
};

const subagentChanges = (run: SubagentRun): string | undefined => {
  if (run.mode !== "implement" || run.status === "running" || run.status === "stopping") return undefined;
  const integration = run.integration;
  if (!integration) return run.workspace?.isolation === "worktree" ? "changes held; resolve with subagent.integrate" : undefined;
  const files = integration.files.length ? ` (${integration.files.slice(0, 4).map(file => file.path).join(", ")}${integration.files.length > 4 ? ", …" : ""})` : "";
  if (["held", "conflict", "failed"].includes(integration.status)) return `changes ${integration.status}${files}; resolve with subagent.integrate`;
  if (integration.status === "applied" && integration.markers?.length) return `changes applied with conflict markers in ${integration.markers.join(", ")}`;
  return `changes ${integration.status}${files}`;
};

const subagentAssignment = (run: SubagentRun): string | undefined => {
  const scope = run.targetScope;
  if (scope) {
    const parts = [
      scope.surfaceIds.length ? `surfaces=[${scope.surfaceIds.slice(0, 6).join(",")}]` : "",
      scope.hosts.length ? `hosts=[${scope.hosts.slice(0, 4).join(",")}]` : "",
      scope.routePrefixes.length ? `routes=[${scope.routePrefixes.slice(0, 4).join(",")}]` : "",
      scope.vulnFamilies.length ? `families=[${scope.vulnFamilies.slice(0, 4).join(",")}]` : "",
    ].filter(Boolean);
    if (parts.length) return parts.join(" ");
  }
  const owned = run.mode === "implement" && run.scope?.length
    ? `scope=[${run.scope.slice(0, 6).join(",")}${run.scope.length > 6 ? ",…" : ""}]`
    : undefined;
  const prompt = run.prompt.replace(/\s+/g, " ").trim();
  const task = prompt && prompt !== run.title.trim() ? prompt : undefined;
  if (owned && task) return `${owned} ${task}`;
  return owned ?? task;
};

const subagentReadDigest = (run: SubagentRun): string | undefined => {
  const findings = findingsDigest(deliveryEvidence(run));
  const debriefParts = [
    run.debrief?.createdFiles.length ? `files: ${run.debrief.createdFiles.slice(0, 4).join(", ")}` : "",
    run.debrief?.spinoffSurfaces.length ? `spinoffs: ${run.debrief.spinoffSurfaces.slice(0, 3).join(", ")}` : "",
  ].filter(Boolean);
  const combined = [findings, ...debriefParts].filter(Boolean).join(" · ");
  return combined || undefined;
};

const subagentPriority = (run: SubagentRun): number => {
  if (isLiveSubagentRun(run) || run.reviewState === "in_review" || run.status === "paused") return 2;
  return needsSubagentAttention(run) ? 1 : 0;
};

const envelopeSubagent = (run: SubagentRun): EnvelopeSubagentState => {
  const result = subagentResult(run);
  let digest = result === "read" ? subagentReadDigest(run) : undefined;
  if (result === "none") digest = run.error;
  if (result === "decision" && run.pause) {
    const calls = run.pause.recentCalls.map((call) => call.replace(/\s+/g, " ").slice(0, 46));
    digest = `${pauseDescription(run.pause)}. Stop or restart action=followup with the remaining question. Last calls: ${JSON.stringify(calls)}`;
  }
  const assignment = subagentAssignment(run);
  const changes = subagentChanges(run);
  const queuedMessages = run.inbox?.length ?? 0;
  const unreadMail = run.outbox?.length ?? 0;
  const urgentMail = run.outbox?.filter((message) => message.priority === "urgent").length ?? 0;
  const compacted = Boolean(run.compaction && (result === "running" || result === "none"));
  return {
    id: run.id,
    title: run.title,
    status: run.status,
    attempt: run.attempt,
    result,
    ...(run.role ? { role: run.role } : {}),
    ...(run.reviewState ? { reviewState: run.reviewState } : {}),
    ...(queuedMessages ? { queuedMessages, ...(run.queuedAt !== undefined ? { queuedForDispatch: true } : {}) } : {}),
    ...(unreadMail ? { unreadMail, ...(urgentMail ? { urgentMail } : {}) } : {}),
    ...(compacted ? { compacted: true } : {}),
    ...(assignment ? { assignment } : {}),
    ...(digest ? { digest } : {}),
    ...(changes ? { changes } : {}),
  };
};

export function collectManagerOrchestrationState(
  manager: SubagentManager | undefined,
  hackerActive = false,
): EnvelopeOrchestrationState | undefined {
  if (!manager) return undefined;
  const runs = manager.list();
  const state = manager.orchestrationState();
  if (!manager.enabled && !state && !runs.length) return undefined;
  const summary = manager.orchestrationSummary();
  const queuedFollowups = runs.filter((run) => run.queuedAt !== undefined || Boolean(run.inbox?.length)).length;
  const unreadMail = runs.reduce((total, run) => total + (run.outbox?.length ?? 0), 0);
  const live = summary?.liveChildren ?? runs.filter(isLiveSubagentRun).length;
  const partitions = state?.partitions ?? [];
  return {
    enabled: manager.enabled,
    ...(hackerActive ? { hackerActive: true } : {}),
    capacity: manager.capacity,
    live,
    freeSlots: Math.max(0, manager.capacity - live),
    ...(queuedFollowups ? { queuedFollowups } : {}),
    ...(unreadMail ? { unreadMail } : {}),
    ...(summary ? {
      phase: summary.phase,
      ...(summary.activeReviewKey ? { activeReviewKey: summary.activeReviewKey } : {}),
      ...(summary.queuedReviews ? { queuedReviews: summary.queuedReviews } : {}),
      ...(summary.pendingPartitions ? { pendingPartitions: summary.pendingPartitions } : {}),
      ...(summary.unvalidatedFindings ? { unvalidatedFindings: summary.unvalidatedFindings } : {}),
      ...(summary.staleReports ? { staleReports: summary.staleReports } : {}),
    } : {}),
    ...(state ? {
      targetDir: state.targetDir,
      assignedPartitions: partitions.filter((partition) => partition.status === "assigned").length,
      donePartitions: partitions.filter((partition) => partition.status === "completed").length,
      ...(partitions.some((partition) => partition.status === "blocked") ? { blockedPartitions: partitions.filter((partition) => partition.status === "blocked").length } : {}),
      leases: manager.hackerLeases().length,
      reviewedFindings: state.findings.length,
      capabilities: state.capabilities.length,
      deadEnds: state.deadEnds.length,
      coverageEpoch: state.coverageEpoch,
      reconRevisions: state.reconRevisions,
      reviewerRounds: state.reviewerRounds,
    } : {}),
  };
}

export const collectCompactionEnvelopeInput = async (
  ports: CompactionDurableEnvelopePorts,
): Promise<DurableEnvelopeInput> => {
  const plan = await ports.loadPlan();
  const root = ports.getProjectRoot() ?? plan?.meta?.projectRoot;
  const consumed = consumedResults(ports.messages);
  const pending = ports.getPendingNotifications();
  const consumedIds = new Set(consumed.notifications);
  const unread = pending.filter((notification) => !consumedIds.has(notification.id));
  const { liveJobs, finishedJobs } = collectJobs(ports);
  const subagents = [...ports.getSubagents()]
    .sort((a, b) => subagentPriority(a) - subagentPriority(b))
    .map(envelopeSubagent);
  const orchestration = ports.getOrchestration?.();
  const credentials = collectUserCredentials(ports.messages, isDurableEnvelopeContent);
  return {
    ...(plan ? { plan } : {}),
    ...(ports.outcome ? { outcome: ports.outcome } : {}),
    ...(ports.ledger ? { ledger: ports.ledger } : {}),
    ...(root ? { projectRoot: root } : {}),
    ...(root
      ? {
          packageManager:
            plan?.meta?.packageManager ?? ports.detectPackageManager(root),
        }
      : {}),
    responder: {
      unread: unread.map((notification) => notification.id),
      consumed: consumed.notifications,
      unreadJobs: unread.map((notification) => notification.jobId),
      consumedJobs: consumed.jobs,
      ...(consumed.conclusions.length > 0 ? { conclusions: consumed.conclusions } : {}),
    },
    ...(liveJobs.length > 0 ? { liveJobs } : {}),
    ...(finishedJobs.length > 0 ? { finishedJobs } : {}),
    ...(orchestration ? { orchestration } : {}),
    ...(subagents.length > 0 ? { subagents } : {}),
    ...(credentials.length > 0 ? { credentials } : {}),
  };
};

const build = async (
  ports: CompactionDurableEnvelopePorts,
): Promise<string | undefined> =>
  buildDurableEnvelope(await collectCompactionEnvelopeInput(ports));

export const createCompactionDurableEnvelopeBuilder =
  (ports: CompactionDurableEnvelopePorts) => (): Promise<string | undefined> =>
    build(ports);
