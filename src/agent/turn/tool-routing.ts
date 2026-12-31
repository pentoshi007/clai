import { supportsMcpSearch } from "../../llm/mcp-search.js";
import { mcpSearchDefinition } from "../../tools/definitions/mcp-search.js";
import { FINDING_TOOLS, FINDING_TOOL_NAMES } from "../../tools/definitions/findings.js";
import type { Mode, ProviderId, ToolDefinition } from "../../types.js";
import type { ToolCallingMode } from "../../llm/tool-protocol.js";
import { modelSupportsVision, resolveToolDialect } from "../../llm/capabilities.js";
import { availableToolNames } from "../../tools/registry.js";
import {
  getToolDefinitions,
  mcpAgentToolNames,
  PLAN_TOOL_NAMES,
  RUNNER_META_TOOL_NAMES,
  TURN_END_TOOL_NAME,
} from "../../tools/definitions.js";
import {
  renderAgentSystemPrompt,
  renderCompactAgentSystemPrompt,
} from "../../prompts/index.js";
import { getReliabilityPolicy } from "../reliability-policy.js";
import { withCallScheduling } from "./loop/call-scheduling.js";
import { ALL_SUBAGENT_TOOL_NAMES, HACKER_ORCHESTRATION_CONTROL_DEFINITIONS, HACKER_SUBAGENT_DEFINITIONS } from "../../tools/definitions/subagents.js";
import { mcpCodeEnabled } from "../../tools/definitions/mcp-code.js";
import { DEFAULT_IDENTITY, type Identity } from "../../identity.js";
import { applyIdentityToolDescriptions } from "../../tools/definitions/identity-descriptions.js";
import { getConfig, isHackerOrchestrationFeatureEnabled } from "../../store/config.js";
import { isHackerOrchestrationActive } from "../subagents/hacker-types.js";

export interface ToolRoutingInput {
  readonly mode: Mode;
  readonly identity?: Identity | undefined;
  readonly mcpPresent: boolean;
  readonly subagents: boolean;
  readonly toolCalling: ToolCallingMode | undefined;
  readonly useCompactSystemPrompt: () => boolean;
  readonly compactPromptModes?: Map<string, boolean>;
}

export interface ToolRouting {
  readonly routeToolNames: (provider: ProviderId, model: string) => string[];
  readonly resolveNativeTools: (
    provider: ProviderId,
    model: string,
  ) => { dialect: ReturnType<typeof resolveToolDialect>; native: boolean };
  readonly selectToolDefs: (
    native: boolean,
    compact: boolean,
    provider: ProviderId,
    model: string,
  ) => ToolDefinition[] | undefined;
  readonly buildStableSystemContent: (
    native: boolean,
    provider: ProviderId,
    model: string,
  ) => string;
  readonly stableSystemIncludesExecutionRules: (
    provider: ProviderId,
    model: string,
  ) => boolean;
}

const subagentToolNames: ReadonlySet<string> = new Set(ALL_SUBAGENT_TOOL_NAMES);
const hackerSubagentOverrides = new Map(HACKER_SUBAGENT_DEFINITIONS.map((tool) => [tool.name, tool]));

const nameAllowed = (
  name: string,
  provider: ProviderId,
  model: string,
  subagents: boolean,
): boolean => {
  if (subagentToolNames.has(name)) return subagents;
  if (name === "image.view") return modelSupportsVision(provider, model);
  return true;
};

export const shouldUseCompactSystemPrompt = (
  inputTokenBudget: number | undefined,
  effectiveLimit: number,
): boolean => inputTokenBudget !== undefined || effectiveLimit <= 65_536;

function hackerOrchestrationActive(input: ToolRoutingInput): boolean {
  return isHackerOrchestrationActive({
    identity: input.identity ?? DEFAULT_IDENTITY,
    mode: input.mode,
    isPlanMode: input.mode === "plan",
    orchestrationEnabled: input.subagents,
    featureEnabled: isHackerOrchestrationFeatureEnabled(getConfig()),
  });
}

function hackerToolAllowed(name: string, hacker: boolean): boolean {
  if (name === "subagent.reviewDone" || name === "orchestration.status") return hacker;
  if (name === "subagent.integrate") return !hacker;
  return true;
}

function metaTools(input: ToolRoutingInput, orchestrated: boolean): string[] {
  const names = [...RUNNER_META_TOOL_NAMES];
  if (input.identity !== "hacker") return names;
  const shared = names.filter(name => !PLAN_TOOL_NAMES.has(name));
  if (input.mode === "ask") return shared;
  if (!orchestrated) shared.push(TURN_END_TOOL_NAME);
  return [...shared, ...FINDING_TOOL_NAMES];
}

function toolNames(input: ToolRoutingInput, provider: ProviderId, model: string): string[] {
  const hacker = hackerOrchestrationActive(input);
  const names = [...availableToolNames(), ...metaTools(input, hacker)];
  if (input.mcpPresent) {
    names.push(...mcpAgentToolNames(input.mode === "ask"));
    if (input.mode === "agent" && mcpCodeEnabled()) names.push("mcp.execute");
  }
  if (hacker) names.push("subagent.reviewDone", "orchestration.status");
  return names.filter(name => nameAllowed(name, provider, model, input.subagents) && hackerToolAllowed(name, hacker));
}

function createToolDefSelector(
  input: ToolRoutingInput,
  identity: Identity,
  schemas: Map<string, ToolDefinition[]>,
  routeToolNames: (provider: ProviderId, model: string) => string[],
) {
  return (
    native: boolean,
    _compact: boolean,
    provider: ProviderId,
    model: string,
  ): ToolDefinition[] | undefined => {
    if (!native) return undefined;
    const key = JSON.stringify([provider, model, modelSupportsVision(provider, model)]);
    const cached = schemas.get(key);
    if (cached) return cached.slice();
    const allow = new Set(routeToolNames(provider, model));
    const hacker = hackerOrchestrationActive(input);
    const catalog = getToolDefinitions();
    if (identity === "hacker") catalog.push(...FINDING_TOOLS);
    if (hacker) catalog.push(...HACKER_ORCHESTRATION_CONTROL_DEFINITIONS);
    const tools = catalog
      .filter(definition => allow.has(definition.name))
      .map(definition => (hacker ? hackerSubagentOverrides.get(definition.name) ?? definition : definition))
      .map(withCallScheduling);
    if (input.mcpPresent && supportsMcpSearch(provider, model)) tools.push(mcpSearchDefinition);
    const definitions = applyIdentityToolDescriptions(tools, identity);
    schemas.set(key, definitions);
    return definitions.slice();
  };
}

export const createToolRouting = (input: ToolRoutingInput): ToolRouting => {
  const identity = input.identity ?? DEFAULT_IDENTITY;
  const compactPromptModes = input.compactPromptModes ?? new Map<string, boolean>();
  const systems = new Map<string, string>();
  const schemas = new Map<string, ToolDefinition[]>();
  const routeToolNames = (provider: ProviderId, model: string) => toolNames(input, provider, model);

  const resolveNativeTools = (
    provider: ProviderId,
    model: string,
  ): { dialect: ReturnType<typeof resolveToolDialect>; native: boolean } => {
    const dialect = resolveToolDialect(provider, model, input.toolCalling);
    return { dialect, native: dialect !== "none" };
  };

  const selectToolDefs = createToolDefSelector(input, identity, schemas, routeToolNames);

  const compactPromptFor = (provider: ProviderId, model: string): boolean => {
    const route = JSON.stringify([identity, provider, model]);
    const compact = compactPromptModes.get(route) ?? input.useCompactSystemPrompt();
    compactPromptModes.set(route, compact);
    return compact;
  };

  const buildStableSystemContent = (
    native: boolean,
    provider: ProviderId,
    model: string,
  ): string => {
    const imageView = modelSupportsVision(provider, model);
    const key = JSON.stringify([provider, model, native, imageView]);
    const cached = systems.get(key);
    if (cached !== undefined) return cached;
    const render = compactPromptFor(provider, model)
      ? renderCompactAgentSystemPrompt
      : renderAgentSystemPrompt;
    const system = render(routeToolNames(provider, model).join(", "), {
      nativeTools: native,
      stableEnvironment: true,
      imageView,
      subagents: input.subagents,
      identity,
      orchestrationActive: hackerOrchestrationActive(input),
      ...(native ? { slimNative: getReliabilityPolicy().slimNativePrompt } : {}),
    });
    systems.set(key, system);
    return system;
  };

  return {
    routeToolNames,
    resolveNativeTools,
    selectToolDefs,
    buildStableSystemContent,
    stableSystemIncludesExecutionRules: (provider, model) =>
      !compactPromptFor(provider, model),
  };
};
