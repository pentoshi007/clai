import type { Mode } from "../types.js";

export const BROWSER_SKILL = "agent-browser";

export const BROWSER_POLICY = `# BROWSER OPERATION

Before operating a browser, including mid-task UI verification, load agent-browser with skill.load unless its full instructions are already live. In Agent mode use agent-browser via shell.exec by default; follow its setup if missing, even without npm. This takes precedence over general MCP preferences. Use \`clai browser attach\` for one pinned tab in the user's running Chrome Default; never close, kill or restart normal Chrome, log out, copy profiles or fall back to a fresh browser. No CAPTCHA solvers, stealth or fingerprint spoofing. Leave blocked tabs open, ask only at the end and detach with \`agent-browser --session NAME close\` (never \`close --all\`). Switch tools only by explicit choice, concrete fit or verified blocker; state why and respect permissions and profile boundaries. Static reading and raw HTTP checks do not require a browser.`;

const otherTool = /\b(?:playwright|puppeteer|selenium|cypress|curl|(?:web|http)\.fetch|(?:chrome|firefox)(?: devtools)? mcp|mcp:(?:chrome|firefox))\b/i;
const exclusion = /\b(?:no|skip|avoid|without|do not|don't|never)\b[^.!?]{0,40}\b(?:browser|browsing|screenshots?)\b/i;
const chosen = /^(?:use|run) agent-browser\b(?! (?:--version|--help|help)\b)/i;
const navigate = /^(?:open|go to|navigate to|visit|launch|browse(?: to)?|screenshot) (?:up )?(?:(?:a|an|the|my|this|our) )?/i;
const address = /^(?:https?:\/\/|www\.|localhost\b|127\.0\.0\.1\b|\[::1\]|(?:[\w-]+\.)+(?:com|org|net|io|dev|app|ai|co|test|[a-z]{2,}(?=\/))\b(?!\.[\w-]))/i;
const webTarget = /^(?:web ?site|site|web ?page|page|web app|browser|chrome|chromium)(?! (?:config|file|component|source)\b)(?=\s|[.,!;]?$)/i;
const interaction = /^(?:click |fill (?:out |in )?(?:the |this )?form\b|(?:use|run|operate) (?:a |the )?browser\b)/i;
const scroll = /^scroll (?:up|down|to|(?:through )?(?:the |this )?(?:web ?page|page|site|feed|website))\b(?!.*\b(?:logs?|terminal|editor|file)\b)/i;
const capture = /^(?:take|capture|save) (?:a |the )?(?:full[- ]page )?screenshots?\b/i;
const verify = /^(?:test|check|verify|inspect|exercise|try|open|run|navigate|view)\b/i;
const visual = /\b(?:(?:in|using|opening|via) (?:a |the )?(?:real )?browser|web app|website|web ui|browser automation)\b/i;
const rawRequest = /\b(?:api|endpoint|headers?|health|status code|response body)\b/i;

function opensBrowserTarget(task: string): boolean {
  const command = task.match(navigate);
  if (!command) return false;
  const destination = task.slice(command[0].length);
  return address.test(destination) || webTarget.test(destination);
}

function browserAction(action: string): boolean {
  const task = action.replace(/^(?:please |now |i (?:want|need) you to )+/i, "");
  if (chosen.test(task) || interaction.test(task) || capture.test(task) || scroll.test(task)) return true;
  if (opensBrowserTarget(task)) return true;
  if (!verify.test(task) || rawRequest.test(task)) return false;
  return visual.test(task) || task.split(" ").some(word => address.test(word));
}

export function requestsBrowserOperation(prompt: string, mode: Mode, informational: boolean): boolean {
  if (mode !== "agent") return false;
  const text = prompt.trim().replace(/\s+/g, " ");
  if (exclusion.test(text) || (otherTool.test(text) && !chosen.test(text))) return false;
  const actions = text.split(/(?:[.;] |,? (?:and then|and|then) )/i);
  return informational ? browserAction(actions[0]!) : actions.some(browserAction);
}
