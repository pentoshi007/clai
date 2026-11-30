import { getConfig, type ClaiConfig } from "../../store/config/endpoints.js";
import type { ProviderId } from "../../types.js";
import { resolveSubagentModelChain, type SubagentModelRoute } from "./model-chain.js";
import { sameModel } from "./model-identity.js";
import type { SubagentStrategy } from "./types.js";

export type SubagentStrategySetting = "auto" | SubagentStrategy;

export interface ResolvedSubagentStrategy {
  readonly strategy: SubagentStrategy;
  readonly setting: SubagentStrategySetting;
  readonly route: SubagentModelRoute;
  readonly reason: "override" | "inherited" | "same-model" | "different-model";
}

export function subagentStrategySetting(config: Pick<ClaiConfig, "subagentStrategy"> = getConfig()): SubagentStrategySetting {
  const value = config.subagentStrategy;
  return value === "peer" || value === "tiered" ? value : "auto";
}

export function resolveSubagentStrategy(
  main: { readonly provider: ProviderId; readonly model: string },
  config: Pick<ClaiConfig, "subagentModels" | "customProviders" | "subagentStrategy"> = getConfig(),
): ResolvedSubagentStrategy {
  const setting = subagentStrategySetting(config);
  const configured = resolveSubagentModelChain(config)[0];
  const route = configured ?? { provider: main.provider, model: main.model };
  if (setting !== "auto") return { strategy: setting, setting, route, reason: "override" };
  if (!configured) return { strategy: "peer", setting, route, reason: "inherited" };
  return sameModel(main, configured)
    ? { strategy: "peer", setting, route, reason: "same-model" }
    : { strategy: "tiered", setting, route, reason: "different-model" };
}
