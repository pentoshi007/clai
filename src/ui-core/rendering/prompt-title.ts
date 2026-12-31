import type { PromptOrigin } from "../../app/ports/prompt-origin.js";
import { sanitizeDisplayText } from "./sanitize-display.js";
import { clipEndText } from "./text-width.js";

export function promptTitle({ requester }: PromptOrigin, title: string): string {
  if (!requester) return title;
  if (requester === "main") return `main · ${title}`;
  const name = sanitizeDisplayText(requester.title).replace(/[\u202a-\u202e\u2066-\u2069]/g, "").replace(/\s+/g, " ").trim();
  const agent = `sub-${requester.number}`;
  return [agent, title, clipEndText(name, 32)].filter(Boolean).join(" · ");
}
