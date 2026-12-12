import { installTerminalBackground, type BackgroundTerminal } from "../../os/terminal-background.js";
import { themeFor } from "../rendering/theme.js";
import type { TerminalCapabilityReport } from "./capabilities.js";

export function matchTerminalBackground(
  capabilities: TerminalCapabilityReport,
  terminal?: BackgroundTerminal,
): () => void {
  if (!capabilities.isTTY || capabilities.noColor || capabilities.colorMode !== "truecolor") return () => {};
  return installTerminalBackground(themeFor(capabilities.themeHint).background.hex, terminal);
}
