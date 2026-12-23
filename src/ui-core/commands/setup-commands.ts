import type { CommandInvocation } from "../../app/commands/command.js";
import type { AppServices } from "../bootstrap/composition-root.js";

export const SETUP_PROMPT = [
  "Load the clai-superman-skill with skill.load, then read references/tooling-by-phase.md and use its \"Tool inventory (the /setup list)\" section.",
  "Set up this machine for the skill: detect the OS and architecture, check every listed tool that applies to this platform, install the missing ones, update outdated ones with the same package manager, and verify each installed tool runs.",
  "Skip any tool that is not available or supported on this machine's OS or architecture and record it as skipped instead of forcing it; never touch unrelated project files, never install unverified code, and finish with a concise table of already present, installed, updated, skipped and failed tools.",
].join(" ");

export async function handleSetup(services: AppServices, invocation: CommandInvocation): Promise<void> {
  const extra = invocation.args.trim();
  const prompt = extra ? `${SETUP_PROMPT}\n\nAdditional instructions: ${extra}` : SETUP_PROMPT;
  const state = services.session.getState();
  if (state.running || state.compacting) services.session.enqueue(prompt);
  else await services.session.submit(prompt);
}
