import type { AppServices } from "../bootstrap/composition-root.js";
import { consumePlanSuggestionInput } from "../plan/plan-lifecycle.js";

export async function submitComposerPrompt(services: AppServices, text: string): Promise<void> {
  const suggestion = consumePlanSuggestionInput(services, text);
  const prompt = suggestion?.modelPrompt ?? text;
  const options = suggestion && { displayPrompt: suggestion.displayPrompt };
  const { session } = services;
  const state = session.getState();
  if (state.running || state.compacting) {
    session.enqueue(prompt, {
      ...options,
      delivery: (state.running && state.followUpMode) || "queue",
    });
    return;
  }
  await session.submit(prompt, options);
}
