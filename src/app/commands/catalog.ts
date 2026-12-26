import { codexFallbackModels } from "../../llm/codex-models.js";
import { nvidiaFallbackModels } from "../../llm/nvidia.js";
import { SARVAM_MODELS } from "../../llm/sarvam-models.js";
import { SUBQ_FALLBACK_MODELS } from "../../llm/subq-models.js";

export interface SlashCommand {
  command: string;
  usage?: string;
  description: string;
}

export const slashCommands: SlashCommand[] = [
  { command: "/ask", description: "switch to ask mode" },
  { command: "/agent", description: "switch to agent mode" },
  {
    command: "/identity",
    usage: "[developer|hacker|default <name>|status]",
    description: "switch between Developer (coding) and Hacker (security) identities",
  },
  { command: "/dev", description: "switch to the Developer identity" },
  { command: "/developer", description: "alias for /dev" },
  { command: "/hacker", description: "switch to the Hacker identity" },
  { command: "/hack", description: "alias for /hacker" },
  { command: "/operator", description: "alias for /hacker" },
  { command: "/sec", description: "alias for /hacker" },
  { command: "/redteam", description: "alias for /hacker" },
  { command: "/settings", description: "configure preferences, including automatic tool-output saving" },
  {
    command: "/orchestrator",
    usage: "[on|off|status|models|strategy [auto|peer|tiered]]",
    description: "show delegation status, configure subagent models and strategy, or turn subagents on/off",
  },
  {
    command: "/subagents",
    usage: "[id|stop id|restart id|apply id|discard id]",
    description: "inspect subagents, stop/restart an assignment, or apply/discard held implementation changes",
  },
  {
    command: "/rea",
    usage: "[install|setup|update|use|on|off|status|reconnect|guide|engines|<task>]",
    description: "reverse engineer anything · install, update or attach @rea · engines installs Ghidra on request · prompt-cache safe",
  },
  {
    command: "/setup",
    description: "send a prompt that installs or updates the security tools listed in the superman skill's tooling reference on this machine",
  },
  {
    command: "/rtk",
    usage: "[on|off|status|install|update]",
    description: "compress shell output with rtk to save tokens, prompt-cache safe",
  },
  {
    command: "/model",
    usage: "[name|#|refresh]",
    description: "open picker or switch model; refresh re-fetches instead of using the 2-minute cache",
  },
  {
    command: "/models",
    usage: "[refresh] [filter]",
    description: "browse all models across providers; refresh re-fetches instead of using the 2-minute cache",
  },
  {
    command: "/provider",
    usage: "[name]",
    description: "switch provider or open picker",
  },
  {
    command: "/set",
    usage: "[provider] [key]",
    description: "manage multi API keys (editor) or append one key",
  },
  {
    command: "/unset",
    usage: "[provider]",
    description: "remove all API keys for a provider",
  },
  {
    command: "/keys",
    description: "list providers and multi-keys (masked)",
  },
  {
    command: "/creds",
    description: "manage encrypted freeform credentials and this machine's sudo password",
  },
  {
    command: "/info",
    usage: "[provider]",
    description: "show info for the active or specified provider",
  },
  {
    command: "/search",
    usage: "[provider]",
    description: "switch web.search provider or open picker",
  },
  {
    command: "/search-provider",
    usage: "[provider]",
    description: "alias for /search",
  },
  {
    command: "/effort",
    usage: "[on|off|none|minimal|low|medium|high|xhigh|max|ultra]",
    description: "toggle thinking/effort (interactive picker if no arg)",
  },
  {
    command: "/reasoning",
    usage: "[on|off|none|minimal|low|medium|high|xhigh|max|ultra]",
    description: "alias for /effort",
  },
  {
    command: "/clear",
    description: "delete this session everywhere and start fresh",
  },
  {
    command: "/new",
    description: "start a fresh session",
  },
  {
    command: "/history",
    usage: "[delete <id>]",
    description: "browse past sessions",
  },
  { command: "/save", usage: "<name>", description: "save session" },
  { command: "/prompts", description: "browse this session's user prompts with timestamps, models, providers, and effort" },
  { command: "/changes", description: "show this session's total line additions and removals, grouped by file" },
  { command: "/reset", description: "clear all saved history" },
  { command: "/cwd", usage: "<path>", description: "change working directory" },
  {
    command: "/allow",
    usage: "<tool>|list",
    description: "allow a tool for this session (not persisted)",
  },
  {
    command: "/disallow",
    usage: "<tool>",
    description: "revoke a session allow",
  },
  { command: "/think", description: "show thinking from last response" },
  { command: "/thinking", description: "alias for /think" },
  {
    command: "/output",
    usage: "[last|<id>|list]",
    description: "open tool output (ctrl+O)",
  },
  {
    command: "/jobs",
    usage: "/jobs",
    description: "background jobs and responder status",
  },
  {
    command: "/freeonly",
    usage: "[on|off]",
    description: "skip paid providers when fallback is enabled",
  },
  {
    command: "/fallback",
    usage: "[on|off]",
    description: "try other configured providers after a failure (off by default)",
  },
  {
    command: "/skills",
    usage: "[name|list|refresh]",
    description: "manage Agent Skills",
  },
  {
    command: "/mcp",
    usage:
      "[server|setup [server]|clear <server>|add [guided|json|catalog-name]|login <server>|all|off|list|status|tools [server]|locations|refresh|reconnect <server>|stop <server>|start <server>]",
    description: "manage MCP servers (.clai/mcp.json, off by default)",
  },
  {
    command: "/compact",
    description: "compact session history now",
  },
  { command: "/context", description: "show estimated context size" },
  {
    command: "/usage",
    description: "show token usage per provider/model and API (plus live Kiro plan/credit quota when kiro is active)",
  },
  {
    command: "/plan",
    description: "switch to plan mode: design a plan you approve before anything runs",
  },
  {
    command: "/view-plan",
    description: "view the current plan without changing mode",
  },
  {
    command: "/implement",
    description: "approve the current plan and have clai execute it",
  },
  {
    command: "/discard",
    description: "discard the current plan so later messages ignore it",
  },
  {
    command: "/goal",
    usage: "[<condition>|pause|resume|clear]",
    description: "keep working until a condition is met; an evaluator checks it after every turn",
  },
  {
    command: "/scope",
    usage: "[status|edit|add --targets <list> --exclude <list>|set|new|clear|inherit]",
    description: "edit this session's authorized and excluded scope targets",
  },
  {
    command: "/privacy",
    usage: "[status|clear-history|clear-logs|clear-artifacts|clear-all|on|off]",
    description: "manage private mode and retention",
  },
  {
    command: "/permissions",
    usage: "[default|auto-allow|full-access]",
    description: "control permission level for tool confirmation prompts",
  },
  { command: "/update", description: "check for updates" },
  {
    command: "/minimise",
    description: "detach this terminal while the session keeps running",
  },
  { command: "/minimize", description: "alias for /minimise" },
  { command: "/minmize", description: "alias for /minimise" },
  {
    command: "/redraw",
    description: "repaint the screen if the terminal cleared or scrambled it (also F5)",
  },
  { command: "/refresh", description: "alias for /redraw" },
  { command: "/exit", description: "quit" },
  { command: "/quit", description: "alias for /exit" },
  { command: "/help", description: "list commands" },
  {
    command: "/shortcuts",
    description: "list keyboard shortcuts (keys, chords, contexts)",
  },
];

export const knownModels: Record<string, string[]> = {
  grok: ["grok-4.7", "grok-4.6", "grok-4.5", "grok-4.3"],
  mistral: ["mistral-small-latest", "mistral-medium-latest", "mistral-large-latest"],
  sarvam: [...SARVAM_MODELS],
  gemini: [
    "gemini-3.5-flash",
    "gemini-3.1-pro-preview",
    "gemini-3-flash-preview",
    "gemini-3.1-flash-lite",
    "gemini-3-pro-preview",
    "gemini-2.5-pro",
    "gemini-2.5-flash",
    "gemini-2.5-flash-lite",
    "gemini-2.0-flash",
    "gemini-2.0-flash-lite",
  ],
  openrouter: [
    "meta-llama/llama-3.3-70b-instruct:free",
    "deepseek/deepseek-v4-flash:free",
    "openai/gpt-oss-20b:free",
    "qwen/qwen3-coder:free",
    "qwen/qwen3-next-80b-a3b-instruct:free",
    "google/gemma-4-31b-it:free",
    "nvidia/nemotron-3-nano-30b-a3b:free",
    "z-ai/glm-4.5-air:free",
    "moonshotai/kimi-k2.6",
    "meta-llama/llama-4-maverick",
    "google/gemini-2.5-flash",
  ],
  openai: [
    "gpt-5.5",
    "gpt-5.5-pro",
    "gpt-5.4",
    "gpt-5.4-pro",
    "gpt-5.4-mini",
    "gpt-5.4-nano",
    "gpt-rosalind",
    "gpt-realtime-2",
    "openai/gpt-oss-20b",
    "openai/gpt-oss-120b",
    "gpt-5",
    "gpt-5-mini",
    "gpt-5-nano",
    "gpt-4o-mini",
    "gpt-4o",
  ],
  anthropic: [
    "claude-opus-4-7",
    "claude-sonnet-4-6",
    "claude-haiku-4-5",
    "claude-opus-4-6",
    "claude-sonnet-4-5",
    "claude-3-5-sonnet-latest",
    "claude-3-5-haiku-latest",
  ],
  nvidia: nvidiaFallbackModels,
  ollama: [
    "llama3.3:70b",
    "llama3.2:3b",
    "llama3.1:8b",
    "qwen2.5:7b",
    "qwen2.5-coder:7b",
    "deepseek-r1:7b",
    "mistral:7b",
    "gemma3:9b",
    "phi4:14b",
    "codellama:7b",
  ],
  agentrouter: [
    "claude-opus-4-6",
    "claude-opus-4-7",
    "claude-opus-4-8",
    "glm-5.2",
    "gpt-5.5",
  ],
  "aws-mantle": [],
  constellation: ["openai/gpt-5-4-mini"],
  hinoki: ["hinoki-offensive"],
  bynara: [
    "mimo-v2.5-free",
    "mimo-v2.5-pro-free",
    "mistral-large",
    "mistral-medium-3-5",
    "mimo-v2.5",
    "mimo-v2.5-pro",
    "mimo-v2.5-hermes",
    "mimo-v2.5-pro-hermes",
    "mimo-v2.5-pro-ultraspeed",
    "claude-opus-4.7",
    "claude-opus-4.8",
    "claude-sonnet-4.6",
    "claude-sonnet-4.5",
    "claude-haiku-4.5",
    "deepseek-v4-flash",
    "deepseek-v4-pro",
    "gemini-3-flash",
    "gemini-3.1-pro",
    "gemini-3.5-flash",
    "gemini-2.5-flash",
    "glm-5.1",
    "glm-5.2",
    "gpt-5.4",
    "gpt-5.5",
    "kimi-k2.6",
    "kimi-k2.7-code",
    "minimax-m3",
    "qwen-3.7-max",
    "qwen-3.7-plus",
    "qwen-3.7-plus-1m",
    "qwen3.8-flash-free",
    "qwen3.8-27b",
    "qwen-3.8-max-free",
    "bynara-max",
  ],
  "qwen-cloud": [
    "qwen3.7-plus",
    "qwen3.7-max",
    "qwen3.6-flash",
    "qwen3.5-plus",
    "qwen3.5-flash",
  ],
  modal: ["moonshotai/Kimi-K3", "Qwen/Qwen3.5-4B"],
  lightning: [
    "openai/gpt-5",
    "openai/gpt-5-mini",
    "openai/gpt-5-nano",
    "openai/gpt-5.4-2026-03-05",
    "openai/gpt-5.4-mini-2026-03-17",
    "openai/gpt-5.5-2026-04-23",
    "openai/gpt-5.6-sol",
    "openai/gpt-5.6-luna",
    "openai/gpt-4.1",
    "openai/gpt-4o",
    "openai/o3",
    "openai/o3-mini",
    "anthropic/claude-opus-4-8",
    "anthropic/claude-opus-4-7",
    "anthropic/claude-sonnet-4-6",
    "anthropic/claude-haiku-4-5-20251001",
    "anthropic/claude-fable-5",
    "google/gemini-3.5-flash",
    "google/gemini-3.1-pro-preview",
    "google/gemini-3-flash-preview",
    "google/gemini-2.5-pro",
    "google/gemini-2.5-flash",
    "lightning-ai/gpt-oss-120b",
    "lightning-ai/gpt-oss-20b",
    "lightning-ai/deepseek-v4-pro",
    "lightning-ai/gemma-4-31B-it",
    "lightning-ai/nemotron-3-ultra-550b-a55b",
    "lightning-ai/nemotron-3-nano-omni-30b-a3b-reasoning",
  ],
  orcarouter: [
    "orcarouter/auto",
    "openai/gpt-4o-mini",
    "openai/gpt-4o",
    "openai/gpt-5",
    "openai/gpt-5-mini",
    "openai/o3-mini",
    "openai/o4-mini",
    "anthropic/claude-sonnet-4.6",
    "anthropic/claude-opus-4.7",
    "google/gemini-2.5-flash",
    "google/gemini-2.5-pro",
    "google/gemini-3-pro-preview",
    "deepseek/deepseek-chat",
    "deepseek/deepseek-reasoner",
    "grok/grok-4-fast-reasoning",
    "qwen/qwen3-max",
    "qwen/qwen3.6-plus",
    "kimi/kimi-k2.6",
    "minimax/minimax-m2.7",
    "z-ai/glm-5.1",
  ],
  tokenharbor: [
    "claude-sonnet-5.5",
    "claude-opus-5.5",
    "claude-fable-5.1",
    "gpt-6-astra",
    "gpt-6.1-sol",
    "grok-4.7",
    "qwen3.8-max",
    "glm-5.3",
    "kimi-k3",
    "muse-spark-1-3",
  ],
  "merge-gateway": [
    "openai/gpt-5.2",
    "openai/gpt-5.2-mini",
    "openai/gpt-4o",
    "openai/gpt-4o-mini",
    "openai/o4-mini",
    "anthropic/claude-sonnet-4-6",
    "anthropic/claude-opus-4-6",
    "anthropic/claude-3-5-haiku-20241022",
    "google/gemini-3.5-flash",
    "google/gemini-2.0-flash",
    "google/gemini-2.5-pro",
    "deepseek/deepseek-chat",
    "deepseek/deepseek-reasoner",
    "meta/llama-3.3-70b-instruct",
    "mistral/mistral-large-latest",
  ],
  explabs: [
    "claude-fable-5.1",
    "claude-fable-5",
    "claude-opus-5",
    "claude-sonnet-5",
    "gpt-5.6-sol",
    "gpt-5.6-luna",
    "gemini-3.7-flash",
    "kimi-k3",
    "glm-5.3",
    "glm-5.3-flash",
    "deepseek-v4-flash",
    "qwen3.8-27b",
  ],
  mimo: [
    "mimo-v2.6-pro",
    "mimo-v2.6-pro-ultraspeed",
    "mimo-v2.6-flash",
    "mimo-v2.5-pro",
    "mimo-v2.5",
    "mimo-v2.5-asr",
    "mimo-v2.5-tts",
    "mimo-v2.5-tts-voiceclone",
    "mimo-v2.5-tts-voicedesign",
  ],
  codex: [...codexFallbackModels],
  copilot: [
    "gpt-4o",
    "gpt-4o-mini",
    "claude-sonnet-4.5",
    "claude-3.5-sonnet",
    "o1",
    "o3-mini",
  ],
  kiro: [
    "claude-sonnet-4.5",
    "claude-sonnet-4.5-thinking",
    "claude-sonnet-4.5-agentic",
    "claude-sonnet-4.5-thinking-agentic",
    "claude-opus-5",
    "claude-opus-5-thinking",
    "claude-opus-5-agentic",
    "claude-opus-5-thinking-agentic",
    "claude-haiku-4.5",
    "claude-haiku-4.5-thinking",
    "claude-haiku-4.5-agentic",
    "claude-haiku-4.5-thinking-agentic",
  ],
  refuseless: [
    "deepseek-v4.1-flash-abliterated",
    "deepseek-v4.1-flash-abliterated-free",
    "deepseek-v4.1-flash-fast",
    "glm-5.3-abliterated",
    "glm-5.3-flash-abliterated",
    "minimax-m3.1-flash",
  ],
  unrestricted: [
    "qwen3.8-27b-uncensored",
    "mimo-v2.6-flash-uncensored",
    "glm-5.3-flash-uncensored",
    "deepseek-v4.1-flash-uncensored",
  ],
  unaligned: [
    "gpt-6-luna",
    "gpt-6-astra",
    "gpt-6.1-sol",
    "claude-sonnet-5-5",
    "claude-opus-5-5",
    "claude-haiku-5-5",
    "glm-5.3",
    "glm-5.3-uncensored",
    "deepseek-v4.1-flash",
    "deepseek-v4.1-flash-1017-abliterated",
    "kimi-k3",
    "grok-4.7",
  ],
  respan: [
    "gpt-5.5",
    "claude-sonnet-4.5",
    "claude-opus-4.5",
    "gemini-2.5-pro",
    "gemini-2.5-flash",
    "deepseek-chat",
    "deepseek-reasoner",
  ],
  subq: [...SUBQ_FALLBACK_MODELS],
  silkcompute: [
    "deepseek-v4.1-flash-1017-uncensored",
    "glm-5.3-flash-uncensored",
    "glm-5.3-uncensored",
    "hy4-uncensored",
    "kimi-k3.1-pro-uncensored",
    "kimi-k3.1-pro",
    "deepseek-v4.1-flash-1017",
  ],
  antigravity: ["gemini-helium", "gemini-4-hydrogen"],
};

export function getKnownModels(provider: string): string[] {
  const normalized = provider.toLowerCase().trim();
  const direct = knownModels[normalized];
  if (direct) return [...direct];
  if (
    normalized === "chatgpt" ||
    normalized.startsWith("chatgpt-") ||
    normalized.startsWith("chatgpt ")
  ) {
    return [...(knownModels.codex ?? [])];
  }
  if (
    normalized === "github-copilot" ||
    normalized === "github copilot" ||
    normalized === "gh-copilot"
  ) {
    return [...(knownModels.copilot ?? [])];
  }
  if (
    normalized === "kiro" ||
    normalized === "kr" ||
    normalized === "kiro-ai" ||
    normalized.startsWith("kiro-")
  ) {
    return [...(knownModels.kiro ?? [])];
  }
  return [];
}

export function inferProviderForModel(model: string): string | undefined {
  const lower = model.toLowerCase();
  for (const [provider, models] of Object.entries(knownModels)) {
    if (models.some((m) => m.toLowerCase() === lower)) {
      return provider;
    }
  }
  return undefined;
}

const knownSlashNames = new Set(
  slashCommands.map((c) => c.command.slice(1).toLowerCase()),
);


export function looksLikeSlashCommand(line: string): boolean {
  if (!line.startsWith("/") || line.length < 2) return false;
  const firstToken = line.slice(1).split(/\s/)[0] ?? "";
  if (firstToken.includes("/") || firstToken.includes("\\")) return false;
  const name = firstToken.toLowerCase();
  
  if (knownSlashNames.has(name)) return true;
  
  return /^[a-z][a-z0-9-]*$/i.test(firstToken);
}

export function slashCommandLabel(command: SlashCommand): string {
  return command.usage
    ? `${command.command} ${command.usage}`
    : command.command;
}

export function slashCommandFilter(line: string): string | null {
  
  if (!line.startsWith("/") || line.length < 1 || /\s/.test(line)) return null;
 
  const firstToken = line.slice(1).split(/\s/)[0] ?? "";
  if (firstToken.includes("/") || firstToken.includes("\\")) return null;
  return line.slice(1).toLowerCase();
}

export function getSlashCommandSuggestions(line: string): SlashCommand[] {
  const filter = slashCommandFilter(line);
  if (filter === null) return [];
  return slashCommands.filter((command) =>
    command.command.slice(1).toLowerCase().startsWith(filter),
  );
}

export function isKnownSlashCommand(command: string): boolean {
  const normalized = command.trim().split(/\s+/, 1)[0]?.toLowerCase();
  return slashCommands.some((item) => item.command === normalized);
}
