import type { AppServices } from "../bootstrap/composition-root.js";
import { openToolOutputPager } from "../rendering/open-tool-output.js";
import { subagentCallTarget } from "../rendering/subagent-call-rows.js";
import type { ToolItem } from "../state/transcript-types.js";

export function openToolCall(services: AppServices, item: ToolItem): void {
  const target = subagentCallTarget(item.name, services.session.spool.tail(item.toolCallId) || item.summary || "");
  if (target && services.agents.activate(target)) return;
  void openToolOutputPager(services, item);
}
