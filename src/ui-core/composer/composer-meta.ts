import { clipEndText } from "../rendering/text-width.js";
import { otherFollowUpMode, type FollowUpMode } from "../../app/follow-up-mode.js";
import { effectiveThinkingEffort } from "../../llm/capabilities.js";
import { permissionModeLabel } from "../../safety/permission-mode.js";
import type { ProviderId, ReasoningPreference } from "../../types.js";

export function composerEffortLabel(
  provider: ProviderId,
  model: string,
  thinking: ReasoningPreference | undefined,
): string | undefined {
  if (thinking?.enabled && thinking.ultra === true) return "ultra";
  return effectiveThinkingEffort(provider, model, thinking);
}

export function formatComposerMeta(
  provider: string | undefined,
  model: string | undefined,
  permissions: string | undefined,
  effort?: string | undefined,
): string {
  const perm = permissionModeLabel(permissions);

  const parts: string[] = [];
  if (provider) parts.push(provider);
  if (model) {
    const modelShown =
      provider && model.startsWith(`${provider}/`)
        ? model.slice(provider.length + 1)
        : model;
    if (modelShown) {
      const withEffort = effort ? `${modelShown}(${effort})` : modelShown;
      parts.push(withEffort);
    }
  }
  if (perm) parts.push(perm);

  return parts.join(" · ");
}

export function clipComposerMeta(label: string, inputWidth: number, delivery?: FollowUpMode): string {
  const hint = delivery && `Tab to ${otherFollowUpMode(delivery)}`;
  const text = [hint, label].filter(Boolean).join(" · ");
  const max = Math.max(12, inputWidth - 6);
  if (hint && max <= hint.length + 3 && text !== hint) return hint;
  return clipEndText(text, max);
}
