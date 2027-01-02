import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  renderAskSystemPrompt,
  renderAgentSystemPrompt,
  renderCompactAgentSystemPrompt,
  agentModeDirective,
  planModeDirective,
  _ASK_TEMPLATE,
  _AGENT_TEMPLATE,
  currentDateTimeContext,
  renderRequestEnvironmentContext,
  renderPentestMethodologyContext,
} from "../src/prompts/index.js";
import { EMBEDDED_PROMPTS } from "../src/prompts/embedded.js";
import { createPlan } from "../src/store/plan.js";

describe("prompt rendering", () => {
  it("ask prompt contains ask-mode, no-system-changes instruction", () => {
    const prompt = renderAskSystemPrompt();
    expect(prompt).toContain("ask mode");
    expect(prompt).toContain("do NOT modify the system");
  });

  it("ask prompt enables read-only web research", () => {
    const prompt = renderAskSystemPrompt();
    expect(prompt).toContain("web.search");
    expect(prompt).toContain("READ-ONLY");
    expect(prompt).toContain("Only read-only local inspection/search commands may run here");
  });

  it("ask prompt includes OS info and current date/time", () => {
    const prompt = renderAskSystemPrompt();
    // Should have replaced the {{os}} template
    expect(prompt).not.toContain("{{os}}");
    expect(prompt).not.toContain("{{shell}}");
    expect(prompt).not.toContain("{{datetime}}");
    expect(prompt).toMatch(/\(ISO hour:/);
  });

  it("agent prompt includes tool list", () => {
    const prompt = renderAgentSystemPrompt("shell.exec, fs.read, shell.exec");
    expect(prompt).toContain("shell.exec");
    expect(prompt).toContain("fs.read");
    expect(prompt).toContain("shell.exec");
  });

  it("agent prompt requires exact fs.edit evidence before retrying", () => {
    const prompt = renderAgentSystemPrompt("fs.read, fs.read, fs.edit");
    expect(prompt).toContain("both the exact current oldText and intended newText");
    expect(prompt).toContain("never reconstruct it from memory or a stale preview");
    expect(prompt).toContain("do not repeat the same oldText");
  });

  it("agent prompt has no unresolved template variables", () => {
    const prompt = renderAgentSystemPrompt("shell.exec");
    expect(prompt).not.toContain("{{os}}");
    expect(prompt).not.toContain("{{cwd}}");
    expect(prompt).not.toContain("{{tool_list}}");
    expect(prompt).not.toContain("{{shell}}");
    expect(prompt).not.toContain("{{datetime}}");
  });

  it("keeps the pentesting authorization reminder on the hacker identity only", () => {
    const developer = renderAgentSystemPrompt("shell.exec");
    expect(developer).not.toContain("responsible for authorization");
    const hacker = renderAgentSystemPrompt("shell.exec", { identity: "hacker" });
    expect(hacker).toContain("responsible for authorization");
  });

  it("tells both identities to use the syntax of the execution shell named in Environment", () => {
    for (const identity of ["developer", "hacker"] as const) {
      const prompt = renderAgentSystemPrompt("shell.exec", { identity });
      expect(prompt).not.toContain("POSIX `/bin/sh`");
      expect(prompt).toContain("Commands run in the shell named in Environment; use its syntax.");
      expect(prompt).toContain("On macOS /bin/bash is bash 3.2: no mapfile, associative arrays or ${var,,}.");
    }
  });

  it("agent prompt enforces honesty and current-info behavior", () => {
    const prompt = renderAgentSystemPrompt("shell.exec");
    // Anti-fabrication is the headline rule of the rewritten prompt.
    expect(prompt).toContain("HONESTY");
    expect(prompt).toContain("fabricated success");
    expect(prompt).toContain("report ONLY what the tool output actually showed");
    // Still steers to live data and concrete summaries.
    expect(prompt).toContain("web.search");
    expect(prompt).toContain("current/volatile facts");
    expect(prompt).toContain("summarize the concrete findings");
  });

  it("applies an adaptive professional execution method to every task domain", () => {
    const prompt = renderAgentSystemPrompt("shell.exec, fs.read, fs.edit");
    expect(prompt).toContain("Professional execution method — applies to every domain");
    expect(prompt).toContain("Frame the outcome");
    expect(prompt).toContain("Model the system");
    expect(prompt).toContain("Map material coverage");
    expect(prompt).toContain("Tools and techniques are options, not a ritual sequence");
    expect(prompt).toContain("Verify independently");
    expect(prompt).toContain("Reconcile before stopping");
    expect(prompt).toMatch(/production-grade[\s\S]*evidence-backed saturation/i);
    expect(prompt).toMatch(/remaining uncertainty[\s\S]*explicitly disclosed/i);
  });

  it("gives ask mode an evidence-calibrated professional analysis method", () => {
    const prompt = renderAskSystemPrompt();
    expect(prompt).toContain("# PROFESSIONAL ANALYSIS");
    expect(prompt).toContain("decision or question");
    expect(prompt).toContain("observed fact from inference");
    expect(prompt).toContain("material dimensions inside the requested boundary");
    expect(prompt).toContain("decision-ready answer");
  });

  it("formats date/time context with an hour-stable ISO stamp", () => {
    const when = new Date("2026-05-29T12:34:56.000Z");
    const text = currentDateTimeContext(when);
    // Hour-stable: seconds must not appear in the ISO hour marker.
    expect(text).toMatch(/ISO hour:/);
    expect(text).toMatch(/T\d{2}:00:00\.000Z/);
    expect(text).not.toContain("12:34:56");
  });

  it("keeps system datetime stable within the same local hour", () => {
    const a = new Date("2026-05-29T15:01:02.000");
    const b = new Date("2026-05-29T15:59:58.000");
    expect(currentDateTimeContext(a)).toBe(currentDateTimeContext(b));
  });

  it("agent prompt reserves tasks for substantial work while preserving verify-before-done", () => {
    const prompt = renderAgentSystemPrompt("task.update, plan.create, shell.exec");
    expect(prompt).toMatch(/AGENT-MODE TASKS vs PLAN-MODE TASKS/i);
    expect(prompt).toMatch(/working memory, not a permission gate/i);
    expect(prompt).toMatch(/Create a small outcome-titled task list[\s\S]*for substantial work/i);
    expect(prompt).toMatch(/Do NOT create tasks for easy-to-medium work, even when it takes several steps/i);
    expect(prompt).toMatch(/read\/analyze results|read tool results|READ results|read the results/i);
    expect(prompt).toMatch(/typecheck|automated checks/i);
    expect(prompt).toMatch(/Never mark done before evidence|done only when|Never mark done because/i);
  });

  it("guides lean, scoped subagent briefs without prescribing a fixed workflow", () => {
    const prompt = renderAgentSystemPrompt("subagent.start, subagent.read");
    expect(prompt).toMatch(/primary role is to orchestrate subagents/i);
    expect(prompt).toMatch(/sword for a needle/i);
    expect(prompt).not.toContain("Keep the critical path local");
    expect(prompt).toMatch(/target goal and deliverable/i);
    expect(prompt).toMatch(/relevant surfaces and non-goals/i);
    expect(prompt).toMatch(/appropriate depth and technicality/i);
    expect(prompt).toMatch(/not mandatory phases, step counts, or completion gates/i);
    expect(prompt).toMatch(/never the whole conversation or parent system, project, or skill boilerplate/i);
    expect(prompt).toMatch(/own standalone system prompt and tool set/i);
    expect(prompt).toMatch(/Reuse gathered evidence when relevant to avoid needless reads/i);
    expect(prompt).toMatch(/Research children stop once they have enough evidence or reach their budget/i);
    expect(prompt).toContain("subagent.read view=tools");
    expect(prompt).toMatch(/subagent\.restart with the current attempt[\s\S]*within the original topic/i);
  });

  it("tells the parent how shared implement children, the shared list and discard work", () => {
    const prompt = renderAgentSystemPrompt("subagent.start, subagent.read");
    expect(prompt).toContain("list files several children must change, such as an index, routes or package.json, in shared.");
    expect(prompt).toContain("Implement children edit the shared tree and claim free files on first write; pass isolation worktree for competing experiments");
    expect(prompt).toContain("After writers settle, run the full verification yourself.");
    expect(prompt).toContain("subagent.integrate discard reverts a shared child's edits and keeps later edits by others; a held worktree takes apply, rebase or discard.");
    expect(prompt).not.toContain("Git checkouts merge on completion");
  });

  it("agent prompt preserves explicit whole-program and phase-only boundaries", () => {
    const prompt = renderAgentSystemPrompt("task.add, task.update, fs.read");
    expect(prompt).toMatch(/entire roadmap\/folder\/program|whole roadmap\/program/i);
    expect(prompt).toMatch(/do not stop for a progress summary between phases/i);
    expect(prompt).toMatch(/explicitly limits the request to a phase/i);
    expect(prompt).toMatch(/complete one coherent phase.*ask whether to continue/is);
    expect(prompt).toMatch(/append the next phase.*instead of replacing completed work/is);
  });

  it("agentModeDirective preserves intent and delegates shared execution rules to the constitution", () => {
    const directive = agentModeDirective({ executionRulesInSystem: true });
    expect(directive).toContain("answer questions with grounded analysis");
    expect(directive).toContain("act on clear directives");
    expect(directive).toContain("A build verb inside a question does not authorize edits");
    expect(directive).toContain("professional execution, scope, task, and verification rules");
    expect(directive).toContain("working memory, not permission gates");
    const constitution = renderAgentSystemPrompt("task.add, fs.read, fs.edit");
    expect(constitution).toMatch(/Frame the outcome[\s\S]*Model the system[\s\S]*Map material coverage/);
    expect(constitution).toMatch(/Verify independently[\s\S]*Reconcile before stopping/);
    expect(constitution).toContain("positive, negative, boundary, integration, and regression");
    expect(constitution).toMatch(/task\.add/);
    expect(constitution).toContain('task.update(state:"pending")');
  });

  it("compact constitutions retain the full adaptive mode directive", () => {
    const directive = agentModeDirective();
    expect(directive).toContain("Adaptive professional loop");
    expect(directive).toContain("whole boundary and continue across phase transitions");
    expect(directive).toContain("test positive, negative, boundary, integration, and regression paths");
    expect(directive).toContain("Pair each task with its completion evidence");
  });

  it("planModeDirective is decision-ready planning with coverage and branch conditions", () => {
    const d = planModeDirective();
    expect(d).toMatch(/NOT agent-mode task execution/i);
    expect(d).toMatch(/plan\.create/i);
    expect(d).toMatch(/Do not implement/i);
    expect(d).toMatch(/decision-critical unknowns/i);
    expect(d).toMatch(/coverage map of material surfaces/i);
    expect(d).toMatch(/whole-program\/all-phase requests/i);
    expect(d).toMatch(/phase-only requests must not expand beyond it/i);
    expect(d).toMatch(/tasks as checkable outcomes/i);
    expect(d).toMatch(/not as vague activity labels or hardcoded commands/i);
    expect(d).toMatch(/acceptanceCriteria/i);
    expect(d).toMatch(/branch conditions/i);
    expect(d).toMatch(/cold-start agent/i);
    expect(d).toMatch(/SCOPE AND NON-GOALS/i);
    expect(d).toMatch(/Software\/build roadmap coverage/i);
    expect(d).not.toMatch(/Pentest\/VAPT\/red-team roadmap coverage/i);
    expect(d).not.toMatch(/attack-surface ledger/i);
    const hacker = planModeDirective({ identity: "hacker" });
    expect(hacker).toMatch(/Pentest\/VAPT\/red-team roadmap coverage/i);
    expect(hacker).toMatch(/attack-surface ledger/i);
    expect(hacker).toMatch(/residual\/untested/i);
    expect(d).toMatch(/Every task is an object with title, steps, and acceptanceCriteria/);
    expect(d).toMatch(/Review questions before plan\.create/);
    expect(d).toMatch(/CONVENTIONS TO FOLLOW/);
  });

  it("renderRequestEnvironmentContext includes NO PLAN EXISTS when plan is omitted", () => {
    const envStr = renderRequestEnvironmentContext();
    expect(envStr).toContain("Plan status: NO PLAN EXISTS");
  });

  it("renderRequestEnvironmentContext includes ACTIVE PLAN EXISTS details when plan is passed", () => {
    const plan = createPlan({ sessionId: "p1", goal: "Build web app", detail: "", taskTitles: ["Scaffold", "Implement"] });
    plan.tasks[0]!.state = "done";
    const envStr = renderRequestEnvironmentContext({ plan: { ...plan, status: "in_progress" } });
    expect(envStr).toContain("Plan status: ACTIVE PLAN EXISTS");
    expect(envStr).toContain('goal: "Build web app"');
    expect(envStr).toContain("tasks: 2 total [1 finished]");
    expect(envStr).toContain("one plan.update for a short title covering old and new scope plus all new tasks");
    expect(envStr).toContain("one task.add with a tasks array");
    expect(renderRequestEnvironmentContext({ plan })).toContain("Revise a draft with one complete plan.create");
  });

  it.each([false, true])("guides one plan edit across prompt variants (native=%s)", (nativeTools) => {
    const tools = "plan.create, plan.update, task.add";
    for (const render of [renderAgentSystemPrompt, renderCompactAgentSystemPrompt]) {
      const prompt = render(tools, { nativeTools });
      expect(prompt).toContain("On each follow-up, keep one short goal covering all requests");
      expect(prompt).toMatch(/one plan\.update[^\n]*old and new scope/);
      expect(prompt).toMatch(/one task\.add[^\n]*(new tasks|tasks array)/);
      expect(prompt).toMatch(/one-based position.*insert directly.*task\.move only for existing tasks/);
      expect(prompt).not.toContain("task.add once per genuinely new task");
    }
  });
});

describe("phase 11 — prompt template ↔ markdown drift", () => {
  const readPrompt = (name: string): string =>
    readFileSync(resolve(__dirname, `../src/prompts/${name}`), "utf8").replace(/\r\n/g, "\n");

  it("composed agent and ask markdown matches the inline templates", () => {
    expect(
      readPrompt("system.shared.md") + "\n\n" + readPrompt("system.developer.md"),
    ).toBe(_AGENT_TEMPLATE);
    expect(
      readPrompt("system.ask.shared.md") + "\n\n" + readPrompt("system.ask.developer.md"),
    ).toBe(_ASK_TEMPLATE);
    expect(renderAskSystemPrompt({ identity: "hacker" })).toContain(
      "# IDENTITY — OFFENSIVE SECURITY SPECIALIST",
    );
    expect(renderAskSystemPrompt()).not.toContain(
      "# IDENTITY — OFFENSIVE SECURITY SPECIALIST",
    );
  });

  it("embedded prompts match on-disk markdown (brew/bun binary source)", () => {
    // embed-prompts.mjs must be re-run whenever .md changes; this catches drift.
    const names = [
      "system.shared.md",
      "system.developer.md",
      "system.hacker.md",
      "system.ask.shared.md",
      "system.ask.developer.md",
      "system.ask.hacker.md",
    ] as const;
    for (const name of names) {
      expect(EMBEDDED_PROMPTS[name]).toBe(readPrompt(name));
    }
  });
});

describe("renderPentestMethodologyContext — dynamic request context", () => {
  it("renders the full methodology as a standalone request-context block", () => {
    const full = renderPentestMethodologyContext();
    expect(full).toContain("# PENTEST METHODOLOGY");
    expect(full).toMatch(/Choose each next action by\s+expected information or access gain/);
    expect(full).toContain("**Attack-surface ledger:**");
    expect(full).toContain("candidate dimensions—not a compulsory sequence");
    expect(full).toContain("REPORTING");
    expect(full).not.toContain("# CROSS-OS AWARENESS");
    expect(full).not.toMatch(/\{\{[a-z_]+\}\}/);
  });

  it("keeps the always-on core loop in the sliced form and drops technique detail", () => {
    const sliced = renderPentestMethodologyContext({ full: false });
    const full = renderPentestMethodologyContext({ full: true });
    expect(sliced).toContain("# PENTEST METHODOLOGY");
    expect(sliced).toMatch(/Continue while a realistic in-scope action can\s+materially improve the result/);
    expect(sliced).toContain("**Attack-surface ledger:**");
    expect(sliced).not.toContain("**TECH STACK FINGERPRINTING:**");
    expect(sliced).not.toContain("candidate dimensions—not a compulsory sequence");
    expect(sliced.length).toBeLessThan(full.length);
  });

  it("does not leak into the cached coding constitution", () => {
    const coding = renderAgentSystemPrompt("shell.exec, fs.read");
    expect(coding).not.toContain("**Attack-surface ledger:**");
    expect(coding).not.toContain("# PENTEST METHODOLOGY");
  });
});
