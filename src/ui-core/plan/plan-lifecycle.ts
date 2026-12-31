
import { buildPlanRevisionPrompt } from "../../agent/plan-decision.js";
import { estimateMessagesTokens } from "../../agent/context-manager.js";
import { PLAN_IMPLEMENT_COMPACT_MIN_TOKENS } from "../../agent/plan-implement-compact.js";
import { isPlanSuccessful, type SessionPlan } from "../../store/plan.js";
import { MAIN_AGENT_ID } from "../agents/agent-id.js";
import type { AppServices } from "../bootstrap/composition-root.js";
import { notify, notifyWarn } from "../notify.js";

export const IMPLEMENT_PROMPT_CODING =
  "Plan approved. Execute it. " +
  "Work through pending tasks in dependency order. For each: mark in_progress → do real work → verify → mark done (or failed and recover). " +
  "Skip tasks already done. Adapt if reality differs from the plan. " +
  "Do not claim done without tool evidence. Build for real with fs.write / fs.writeMany when needed. " +
  'For local apps: start the server with shell.exec background:"always", leave it running, report URL + port + job id.';

export const IMPLEMENT_PROMPT_PENTEST =
  "Plan approved. Execute the engagement tasks. " +
  "Work through pending tasks: in_progress → recon/testing with tools → done (or failed with a note). " +
  "Emit independent read-only lookups (web.fetch, curl) together so they run in parallel; run nmap, dig, whois, and other recon commands via shell.exec with the flags the situation calls for; continue when one lookup fails. " +
  "Do NOT start a local dev server, npm run dev, bun run, vite, next, or any background server. " +
  "Do NOT list or read the clai workspace/package.json as a follow-up. Stay on the remote engagement target/scope. " +
  "When all tasks are done, write the report if needed and STOP with findings — no localhost step.";

export const IMPLEMENT_PROMPT = IMPLEMENT_PROMPT_CODING;

let planDecisionHandled = false;

let awaitingPlanSuggestion: AppServices["session"] | undefined;

function dismissPlanConfirmIfOpen(
  services: AppServices,
  result: "implement" | "discard" | "suggest" | "dismiss",
): void {
  const state = services.overlay.getState();
  if (state.kind === "confirm" && state.request.kind === "plan") {
    services.overlay.answerPlanConfirm(result);
  }
}

export function buildImplementPrompt(plan: SessionPlan): string {
  if (plan.kind === "pentest") return IMPLEMENT_PROMPT_PENTEST;
  return IMPLEMENT_PROMPT_CODING;
}

export function isAwaitingPlanSuggestion(): boolean {
  return awaitingPlanSuggestion !== undefined;
}

export function clearAwaitingPlanSuggestion(): void {
  awaitingPlanSuggestion = undefined;
}

export interface PlanSuggestionSubmit {
  readonly modelPrompt: string;
  readonly displayPrompt: string;
}

export function consumePlanSuggestionInput(
  services: AppServices,
  text: string,
): PlanSuggestionSubmit | undefined {
  if (awaitingPlanSuggestion !== services.session) return undefined;
  awaitingPlanSuggestion = undefined;
  if (services.session.identity === "hacker") return undefined;
  const feedback = text.trim();
  if (!feedback) {
    services.session.notice("info", "no plan changes entered — draft unchanged");
    return undefined;
  }
  const plan = services.plan.current();
  services.session.notice("info", "revising plan from your feedback…");
  if (services.session.getState().mode !== "plan") {
    services.session.setMode("plan");
  }
  return {
    modelPrompt: buildPlanRevisionPrompt(feedback, {
      planVersion: plan?.version,
    }),
    displayPrompt: feedback,
  };
}

async function compactResearchForImplement(
  services: AppServices,
): Promise<void> {
  const session = services.session;
  if (session.getState().running || session.getState().compacting) return;

  const messages = session.messages;
  if (messages.length < 4 || estimateMessagesTokens(messages) < PLAN_IMPLEMENT_COMPACT_MIN_TOKENS) return;

  const beforeTranscript = services.transcript.getState();
  try {
    const result = await session.compact(undefined, 2, undefined, { purpose: "plan-implement" });
    if (!result.summarized) {
      services.transcript.hydrate(beforeTranscript, { rebaseSequence: false });
      return;
    }

    const freed = Math.max(0, result.beforeTokens - result.afterTokens);
    const pct =
      result.beforeTokens > 0
        ? Math.round((freed / result.beforeTokens) * 100)
        : 0;
    notify(services, `context compacted for implement · −${pct}%`, {
      key: "plan-compact",
      durationMs: 2200,
    });
  } catch {
    services.transcript.hydrate(beforeTranscript, { rebaseSequence: false });
    notifyWarn(
      services,
      "plan context compaction could not finish",
      { key: "plan-compact", durationMs: 2800 },
    );
  }
}

export async function implementPlan(services: AppServices): Promise<void> {
  if (services.session.identity === "hacker") return;
  const plan = services.plan.current();
  if (!plan) return;
  if (isPlanSuccessful(plan)) return;

  planDecisionHandled = true;
  awaitingPlanSuggestion = undefined;
  dismissPlanConfirmIfOpen(services, "implement");

  await compactResearchForImplement(services);

  services.session.setMode("agent");
  await services.plan.approve();
  services.session.setPlanApproved(true);
  services.session.notice(
    "info",
    "plan accepted — switching to agent mode to execute",
  );

  const prompt = buildImplementPrompt(plan);
  const state = services.session.getState();
  if (state.running || state.compacting) {
    services.session.enqueue(prompt, { displayPrompt: null });
  } else {
    await services.session.submit(prompt, { displayPrompt: null });
  }
}

export async function discardPlan(services: AppServices): Promise<void> {
  if (services.session.identity === "hacker") return;
  planDecisionHandled = true;
  awaitingPlanSuggestion = undefined;
  dismissPlanConfirmIfOpen(services, "discard");
  await services.plan.discard();
  services.session.setPlanApproved(false);
}

export function beginPlanSuggestion(services: AppServices): void {
  planDecisionHandled = true;
  awaitingPlanSuggestion = services.session;
  dismissPlanConfirmIfOpen(services, "suggest");
  services.agents.activate(MAIN_AGENT_ID);
  if (services.session.getState().mode !== "plan") {
    services.session.setMode("plan");
  }
  services.session.notice(
    "info",
    "type plan changes in the input and press enter — agent will revise the draft (or ask if unclear)",
  );
}

function approvalDraft(services: AppServices) {
  if (services.session.identity === "hacker" || services.session.isPlanApproved()) return;
  const plan = services.plan.current();
  if (plan?.status === "draft" && plan.tasks.length > 0) return plan;
}

export async function promptPlanApprovalIfNeeded(services: AppServices): Promise<void> {
  if (services.overlay.isOpen() || awaitingPlanSuggestion) return;
  const plan = approvalDraft(services);
  if (!plan) return;

  planDecisionHandled = false;

  const decision = await services.overlay.openPlanConfirm(
    {
      kind: "plan",
      prompt: `Implement this plan now? "${plan.goal}" — ${plan.tasks.length} task(s). (Y implement · S suggest · P view · N discard · Esc dismiss)`,
    },
    async () => {
      const { formatPlanPagerDocument } = await import(
        "../rendering/plan-view.js"
      );
      services.overlay.openPager(
        `Plan · ${plan.goal}`,
        formatPlanPagerDocument(plan),
        undefined,
        undefined,
        "force",
      );
    },
  );

  if (planDecisionHandled || approvalDraft(services) !== plan) return;

  if (decision === "implement") await implementPlan(services);
  else if (decision === "discard") await discardPlan(services);
  else if (decision === "suggest") beginPlanSuggestion(services);
}
