import { clipEndText } from "../rendering/text-width.js";
import { readArtifactTail } from "../../app/events/artifact-output.js";
import { realpathSync } from "node:fs";
import { clearActiveProjectRoot } from "../../agent/project-root.js";
import {
  getSession,
  listSessionSummaries,
  type HistoryRecord,
} from "../../store/history.js";
import { safeCwd } from "../../os/cwd.js";
import { getProviderModel } from "../../store/config.js";
import {
  loadModelForSession,
  loadSessionModelBinding,
} from "../../store/session-model.js";
import {
  hydrateSessionVisual,
  prepareSessionVisualInput,
  transcriptLooksIncomplete,
} from "../state/transcript-hydrate.js";
import { conversationItemCount, type TranscriptState } from "../state/transcript-types.js";
import type { OutputSpool } from "../../app/events/event-buffer.js";
import type { AppServices } from "./composition-root.js";
import type { ResumeTarget } from "./resume-option.js";
import type { Identity } from "../../identity.js";

export { resolveResumeOption, type ResumeTarget } from "./resume-option.js";

export interface ResumeResolution {
  readonly record: HistoryRecord | undefined;
  readonly error: string | undefined;
}

export interface ResumeOutcome {
  readonly sessionId: string;
  readonly title: string | undefined;
  readonly itemCount: number;
  readonly hasPlan: boolean;
  readonly planTasks: number;
  readonly incomplete: boolean;
}

const CANDIDATE_LIMIT = 500;

export function restoreArtifactOutputs(
  state: TranscriptState,
  spool: Pick<OutputSpool, "defer">,
): void {
  for (const id of state.order) {
    const item = state.byId.get(id);
    if (item?.kind !== "tool") continue;
    const artifactPath = item.artifactPath;
    if (typeof artifactPath !== "string" || artifactPath.length === 0) continue;
    spool.defer(item.toolCallId, () => readArtifactTail(artifactPath));
  }
}

function sameDirectory(left: string | undefined, right: string): boolean {
  if (!left) return false;
  const a = left.replace(/[\\/]+$/, "");
  const b = right.replace(/[\\/]+$/, "");
  if (a === b) return true;
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

async function resolveLatest(scope: "global" | undefined): Promise<ResumeResolution> {
  const summaries = await listSessionSummaries(scope === "global" ? 1 : CANDIDATE_LIMIT, {
    recovery: "blocking",
  });
  if (summaries.length === 0) {
    return { record: undefined, error: "no saved sessions yet" };
  }
  const cwd = safeCwd();
  const chosen =
    scope === "global"
      ? summaries[0]
      : summaries.find((summary) => sameDirectory(summary.cwd, cwd));
  if (!chosen) {
    return { record: undefined, error: undefined };
  }
  const record = await getSession(chosen.id);
  return record
    ? { record, error: undefined }
    : { record: undefined, error: `session ${chosen.id} could not be read` };
}

async function resolveById(id: string): Promise<ResumeResolution> {
  const trimmed = id.trim();
  if (!trimmed) {
    return { record: undefined, error: "a session id is required" };
  }
  const exact = await getSession(trimmed);
  if (exact) return { record: exact, error: undefined };

  const summaries = await listSessionSummaries(CANDIDATE_LIMIT, {
    recovery: "blocking",
  });
  const lower = trimmed.toLowerCase();
  const matches = summaries.filter((summary) =>
    summary.id.toLowerCase().startsWith(lower),
  );
  if (matches.length === 0) {
    return {
      record: undefined,
      error: `no session matches "${trimmed}" — run \`clai history\` to list saved sessions`,
    };
  }
  if (matches.length > 1) {
    const shown = matches
      .slice(0, 5)
      .map((summary) => summary.id)
      .join(", ");
    return {
      record: undefined,
      error: `"${trimmed}" matches ${matches.length} sessions (${shown}${matches.length > 5 ? ", …" : ""}) — pass a longer id`,
    };
  }
  const record = await getSession(matches[0]!.id);
  return record
    ? { record, error: undefined }
    : { record: undefined, error: `session ${matches[0]!.id} could not be read` };
}

export async function resolveResumeTarget(
  target: ResumeTarget,
): Promise<ResumeResolution> {
  try {
    return target.kind === "latest"
      ? await resolveLatest(target.scope)
      : await resolveById(target.id);
  } catch (error) {
    return {
      record: undefined,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function restoredModel(record: HistoryRecord) {
  const fallback = await loadModelForSession(record.id);
  const provider = record.provider ?? fallback.provider;
  const model =
    record.model ??
    (record.provider && record.provider !== fallback.provider
      ? getProviderModel(record.provider)
      : fallback.model);
  const storedThinking =
    record.thinking ??
    (await loadSessionModelBinding(record.id).catch(() => undefined))?.thinking;
  return { provider, model, storedThinking };
}

async function restoreSessionState(services: AppServices, record: HistoryRecord, identity: Identity): Promise<void> {
  const { provider, model, storedThinking } = await restoredModel(record);
  services.session.loadHistory(record.messages, {
    sessionId: record.id,
    title: record.name,
    thinking: storedThinking,
    persistenceRevision: record.revision,
    provider,
    model,
    identity,
    transcript: record.transcript,
    ...(record.changes ? { changes: record.changes } : {}),
    ...(record.unsyncedItemIds?.length ? { unsyncedItemIds: record.unsyncedItemIds } : {}),
    ...(record.previousTurn ? { previousTurn: record.previousTurn } : {}),
    ...(record.contextUsage ? { contextUsage: record.contextUsage } : {}),
    alreadyPersisted: true,
    ...(record.workspaceFolder
      ? {
          workspaceFolder: record.workspaceFolder,
          workspaceCode: record.workspaceCode,
        }
      : {}),
  });
}

function incompleteTranscript(record: HistoryRecord, state: TranscriptState, planTasks: number): boolean {
  const length = record.transcript?.length ?? 0;
  if (transcriptLooksIncomplete(length, record.messages)) return true;
  return planTasks > 0 && length < 8 && ![...state.byId.values()].some(item => item.kind === "tool");
}

export async function applySessionResume(
  services: AppServices,
  record: HistoryRecord,
  identityOverride?: Identity,
): Promise<ResumeOutcome> {
  const identity = identityOverride ?? record.identity ?? services.session.identity;
  if (identity === "hacker") services.plan.clear();
  const plan = identity === "hacker" ? undefined : await services.plan.load(record.id);
  clearActiveProjectRoot();
  await restoreSessionState(services, record, identity);

  const visual = prepareSessionVisualInput(record.transcript, record.messages);
  const hydrated = hydrateSessionVisual(visual.transcript, visual.messages);
  services.transcript.hydrate(hydrated.state, {
    persistBase: record.transcript,
  });
  for (const [toolCallId, output] of hydrated.toolOutputs) {
    services.session.spool.replace(toolCallId, output);
  }
  restoreArtifactOutputs(hydrated.state, services.session.spool);

  services.session.setPlanApproved(
    plan?.status === "approved" || plan?.status === "in_progress",
  );

  const itemCount = conversationItemCount(hydrated.state);
  const planTasks = plan?.tasks.length ?? 0;
  const incomplete = incompleteTranscript(record, hydrated.state, planTasks);

  return {
    sessionId: record.id,
    title: record.name,
    itemCount,
    hasPlan: Boolean(plan),
    planTasks,
    incomplete,
  };
}

export function resumeNotices(
  outcome: ResumeOutcome,
): readonly { readonly level: "info" | "warn"; readonly text: string }[] {  const notices: { level: "info" | "warn"; text: string }[] = [];
  const title = outcome.title?.trim();
  const shortTitle = title ? ` · ${clipEndText(title, 28)}` : "";
  notices.push({
    level: "info",
    text: `resumed${shortTitle}${outcome.hasPlan ? " · plan" : ""} · ${outcome.itemCount} items`,
  });
  if (outcome.incomplete) {
    notices.push({
      level: "warn",
      text:
        outcome.planTasks > 0
          ? "thin history · plan OK · /implement to continue"
          : "thin history · some tools may be missing",
    });
  }
  return notices;
}

export async function applyResumeResolution(
  services: AppServices,
  resolution: ResumeResolution | undefined,
  identityOverride?: Identity,
): Promise<void> {
  if (!resolution) return;
  if (!resolution.record) {
    if (resolution.error) services.session.notice("warn", resolution.error);
    return;
  }
  try {
    const outcome = await applySessionResume(services, resolution.record, identityOverride);
    for (const entry of resumeNotices(outcome)) {
      services.session.notice(entry.level, entry.text);
    }
  } catch (error) {
    services.session.notice(
      "warn",
      `could not resume session: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
