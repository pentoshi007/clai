
import type { AppServices } from "../bootstrap/composition-root.js";
import type { CommandInvocation } from "../../app/commands/command.js";
import type { SubagentRun } from "../../agent/subagents/types.js";
import { discardPlan, implementPlan } from "../plan/plan-lifecycle.js";
import {
  handleAllow,
  handleClear,
  handleCompact,
  handleContext,
  handleCwd,
  handleDisallow,
  handleMode,
  handleNew,
  handleReset,
  handleSave,
  handleThink,
  handleUsage,
} from "./session-commands.js";
import {
  handleExit,
  handleFallback,
  handleFreeOnly,
  handleHelp,
  handleJobs,
  handleMinimise,
  handlePrivacy,
  handleRedraw,
  handleScope,
  handleShortcuts,
  handleUpdate,
} from "./config-commands.js";
import { handleInfo, handleKeys, handleSet, handleUnset } from "./key-commands.js";
import { handleMcp } from "./mcp-commands.js";
import { handleSkills } from "./skill-commands.js";
import { handleRtk } from "./rtk-commands.js";
import { handleRea } from "./rea-commands.js";
import { handleSetup } from "./setup-commands.js";
import { handlePrompts } from "./prompt-commands.js";
import { handleSettings } from "./settings-commands.js";
import { handleCreds } from "./credential-commands.js";
import { handleChanges } from "./change-commands.js";
import { handleGoal } from "./goal-commands.js";
import { handleIdentity, handleIdentityAlias } from "./identity-commands.js";
import { settingBelongsToMainAgent } from "./mode-commands.js";
import { compactSubagent, handleSubagents, handleOrchestration, showSubagentContext } from "./subagent-commands.js";
import {
  handleHistory,
  handleModel,
  handleModels,
  handleOutput,
  handlePermissions,
  handlePlanPager,
  handleProvider,
  handleReasoning,
  handleSearch,
} from "./picker-commands.js";

async function handlePlan(services: AppServices, invocation: CommandInvocation): Promise<void> {
  const subcommand = invocation.args.trim().toLowerCase();
  if (["view", "show"].includes(subcommand)) {
    handlePlanPager(services.agents.active);
    return;
  }
  if (settingBelongsToMainAgent(services, "Mode")) return;
  if (!subcommand || ["mode", "on", "enter"].includes(subcommand)) {
    handleMode(services, "plan");
    if (!subcommand) {
      services.session.notice(
        "info",
        "plan mode · describe the multi-step task; clai drafts a plan for your approval before running anything",
      );
    }
    return;
  }
  if (["off", "agent"].includes(subcommand)) {
    handleMode(services, "agent");
    return;
  }
  services.session.notice("warn", "usage: /plan · /view-plan views the current plan · /agent or /ask leaves plan mode");
}

export function attachCommandHandlers(services: AppServices): void {
  const c = services.commands;
  const mainOnly = (setting: string, handler: (invocation: CommandInvocation) => void | Promise<void>) =>
    (invocation: CommandInvocation): void | Promise<void> => {
      if (!settingBelongsToMainAgent(services, setting)) return handler(invocation);
    };
  const perAgent = (onMain: () => void | Promise<void>, onSubagent: (viewed: AppServices, run: SubagentRun) => void) =>
    (): void | Promise<void> => {
      const run = services.agents.activeRun();
      return run ? onSubagent(services.agents.active, run) : onMain();
    };
  c.setHandler("ask", mainOnly("Mode", () => handleMode(services, "ask")));
  c.setHandler("agent", mainOnly("Mode", () => handleMode(services, "agent")));
  c.setHandler("identity", mainOnly("Identity", (i) => handleIdentity(services, i)));
  c.setHandler("developer", mainOnly("Identity", () => handleIdentityAlias(services, "developer")));
  c.setHandler("hacker", mainOnly("Identity", () => handleIdentityAlias(services, "hacker")));
  c.setHandler("orchestration", (i) => handleOrchestration(services, i));
  c.setHandler("subagents", (i) => handleSubagents(services, i));
  c.setHandler("rtk", (i) => handleRtk(services, i));
  c.setHandler("rea", (i) => handleRea(services, i));
  c.setHandler("setup", (i) => void handleSetup(services, i));
  c.setHandler("model", (i) => handleModel(services.agents.active, i));
  c.setHandler("provider", (i) => handleProvider(services.agents.active, i));
  c.setHandler("search", (i) => handleSearch(services, i));
  c.setHandler("effort", (i) => handleReasoning(services.agents.active, i));
  c.setHandler("history", (i) => handleHistory(services, i));
  c.setHandler("permissions", (i) => handlePermissions(services, i));
  c.setHandler("output", (i) => handleOutput(services.agents.active, i));
  c.setHandler("plan", (i) => handlePlan(services, i));
  c.setHandler("view-plan", () => handlePlanPager(services.agents.active));
  c.setHandler("implement", mainOnly("Plan approval", () => {
    const state = services.session.getState();
    if (state.running || state.compacting) {
      services.session.notice("warn", state.compacting ? "compaction is in progress" : "a turn is already running");
      return;
    }
    void implementPlan(services);
  }));
  c.setHandler("discard", mainOnly("Plan approval", () =>
    void (async () => {
      const before = services.plan.current();
      if (!before) {
        services.session.notice("info", "no active plan to discard");
        return;
      }
      await discardPlan(services);
      services.session.notice("info", `plan discarded · ${before.goal}`);
    })(),
  ));
  c.setHandler("clear", mainOnly("The session", () => void handleClear(services)));
  c.setHandler("goal", mainOnly("The goal", (i) => handleGoal(services, i)));
  c.setHandler("new", () => void handleNew(services));
  c.setHandler("think", () => handleThink(services.agents.active));
  c.setHandler("context", perAgent(() => handleContext(services), showSubagentContext));
  c.setHandler("compact", perAgent(() => void handleCompact(services), compactSubagent));
  attachUtilityCommands(services);
}

function attachUtilityCommands(services: AppServices): void {
  const c = services.commands;
  c.setHandler("usage", () => handleUsage(services));
  c.setHandler("prompts", () => handlePrompts(services));
  c.setHandler("creds", () => handleCreds(services));
  c.setHandler("changes", () => handleChanges(services));
  c.setHandler("skills", (i) => void handleSkills(services, i));
  c.setHandler("mcp", (i) => handleMcp(services, i));
  c.setHandler("save", (i) => void handleSave(services, i));
  c.setHandler("reset", () => void handleReset(services));
  c.setHandler("allow", (i) => handleAllow(services, i));
  c.setHandler("disallow", (i) => handleDisallow(services, i));
  c.setHandler("cwd", (i) => handleCwd(services, i));
  c.setHandler("freeonly", (i) => handleFreeOnly(services, i));
  c.setHandler("fallback", (i) => handleFallback(services, i));
  c.setHandler("scope", (i) => void handleScope(services, i));
  c.setHandler("privacy", (i) => void handlePrivacy(services, i));
  c.setHandler("models", (i) => void handleModels(services.agents.active, i));
  c.setHandler("update", () => void handleUpdate(services));
  c.setHandler("settings", (i) => handleSettings(services, i));
  c.setHandler("help", () => handleHelp(services));
  c.setHandler("shortcuts", () => handleShortcuts(services));
  c.setHandler("minimise", () => handleMinimise(services));
  c.setHandler("redraw", () => handleRedraw(services));
  c.setHandler("exit", () => handleExit(services));
  c.setHandler("set", (i) => void handleSet(services, i));
  c.setHandler("unset", (i) => void handleUnset(services, i));
  c.setHandler("keys", () => void handleKeys(services));
  c.setHandler("info", (i) => void handleInfo(services, i));
  if (c.has("jobs")) c.setHandler("jobs", () => handleJobs(services));
}
