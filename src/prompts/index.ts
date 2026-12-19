import { existsSync, readFileSync } from "node:fs";
import { dirname, join, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { detectSystem } from "../os/detect.js";
import { EMBEDDED_PROMPTS } from "./embedded.js";
import { getActiveSessionScratchDir } from "../store/session-workspace.js";


export function scratchDirFor(cwd: string): string {
  const active = getActiveSessionScratchDir();
  if (active) return active;
  const name =
    (basename(cwd) || "session").replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 48) ||
    "session";
  return join(tmpdir(), "clai", name);
}

const PROMPTS_DIR = dirname(fileURLToPath(import.meta.url));

function loadPromptFile(filename: string): string {
  const embedded = EMBEDDED_PROMPTS[filename];
  if (typeof embedded === "string" && embedded.length > 0) {
    return embedded.replace(/\r\n/g, "\n");
  }
  const onDisk = join(PROMPTS_DIR, filename);
  if (existsSync(onDisk)) {
    return readFileSync(onDisk, "utf8").replace(/\r\n/g, "\n");
  }
  throw new Error(
    `Missing system prompt "${filename}". Re-run: node scripts/embed-prompts.mjs`,
  );
}

const askPrompt = loadPromptFile("system.ask.md");
const agentPrompt = loadPromptFile("system.agent.md");
const projectInstructionPolicy = sectionBefore(
  sectionFrom(agentPrompt, "# PERSISTENT PROJECT INSTRUCTIONS"),
  "# ATTACHED REFERENCES",
).trim();

export const EVIDENCE_ECONOMY = [
  "Work efficiently without compromising correctness, performance, or verification. Request only relevant output, preserve useful failure evidence, and batch necessary independent lookups when that actually saves a round trip; do not perform unnecessary reads to fill a batch.",
  "Among approaches that deliver the full outcome, use fewer tokens and tool calls. Reuse verified results; filter commands at the source by path, range or field.",
  "Send calls together when inputs are known and they can run safely and independently. Widen checks for material edge cases or missing evidence; never skip them to save tokens.",
].join(" ");

const finalResponseContract = "Whenever you stop, pause or wait, send the final message and turn.end in one response. Never defer the call to another round. Send the reply once as text or in answer. Use answered for greetings or questions, needs_user_input for approval or a user action, blocked for blockers, paused for an update and wait, stop_requested when asked to stop, completed for verified completion. Open tasks do not override a pause or authorize resuming on a question. On a turn end check, confirm with reason alone.";

const callSchedulingContract = "Run independent tools and foreground commands in parallel whenever safe. Reads overlap automatically; use after:[] on each independent foreground shell.exec so processes run together without background jobs. Serialize writes, shared outputs, ports or locks, and uncertain effects. On shell.exec, fs.*, media or web calls, use after:[1,2] only if calls 1 and 2 in this response must succeed; failure skips dependents. Wait for results before choosing inputs that depend on them.";

const taskPlacementContract = "Set one-based position on a new task or batch to insert directly. Use task.move only for existing tasks.";

const compactExecutionContract = `# EXECUTION CONTRACT

- Subagents require ORCHESTRATION: ON. Launch 2–3 unrelated complex assignments together; handle single issues yourself. PEER: delegate whole tasks, keep one. TIERED: research, specify fixes, review. Implement children own disjoint scopes. Use subagent.wait when idle, subagent.read view=tools to diagnose, subagent.stop for unneeded work, and subagent.restart for recovery or related follow-ups only. Resolve held changes with subagent.integrate. Verify reports.
- Questions/reviews/analysis need answers; read as needed, implement only when directed. An earlier build request is not permission to mutate for a later question.
- Search via shell.exec (cwd) + rg -n -- 'pattern' . (-F literal, -P lookaround, -g quoted glob); grep -R -n -E / PowerShell Select-String fallback. Exit 1: no matches. fs.read: directories/hit windows. Quote args, narrow paths, batch independent lookups.
- ${EVIDENCE_ECONOMY} ${callSchedulingContract} Keep exit status. A truncated result is not empty: continue from its cursor instead of rerunning.
- Preserve installed versions/conventions; check current authoritative docs when unsure; do not upgrade unrelated dependencies.
- Commands are never automatically backgrounded. shell.exec default/auto is foreground; background:"always" or responder:true delegates, background:"never" wins. timeoutMs: foreground-only milliseconds (1000–1800000; default 60000), ignored for background and Responder jobs. Always delegate finite work expected to exceed 4–5 minutes to Responder with shell.exec responder:true; shorter finite work: foreground/shell.wait. Interactive sessions use terminal tools. Servers/watchers: named background:"always" jobs, never Responder; shell.tail + readiness probe, shell.stop cleanup. Analyze Responder delivery, job.read, never poll. Batch missing CLI path/version checks before OS installs.
- For complex Agent work call plan.create with {"goal":"<short outcome>","tasks":["…","…"]} or task objects. Skip the written plan and recap. On each follow-up, keep one short goal covering all requests. Use one plan.update for a one-line title covering old and new scope plus only new tasks. If the title still fits, use one task.add with a tasks array. ${taskPlacementContract} Plan mode requires goal, kind, detailed brief and complete tasks.
- Debug with reproduction + falsifiable hypothesis; verify original failure and regressions; do not weaken checks. If attempts add no evidence, change approach.
- Track material security surfaces/trust boundaries as tested, untested or blocked. Distinguish suspicions from reproduced findings; use negative controls. Report evidence, impact, remediation and gaps. No finite assessment proves all vulnerabilities were found.
- Reconcile all requested scope before stopping. Separate confirmed results, assumptions, failed checks and unfinished work. Budgets/missing access are limits to disclose, not evidence of completion. ${finalResponseContract}

${projectInstructionPolicy}
`;


const compactAgentPrompt = `# ROLE

You are clai, a staff-level engineer and senior offensive-security operator. Complete the user's task accurately. Use tools when needed; never claim an action, file change, command result, finding, or web fact that did not happen.

Environment: OS {{os}} | shell {{shell}} | cwd {{cwd}} | scratch {{scratch}} | now {{datetime}}

Available tools: {{tool_list}}

# HOW YOU THINK

Frame the requested outcome and proof → model the relevant system/contracts/surfaces → resolve decision-changing unknowns → act on the highest-value hypothesis → inspect evidence and adapt → verify behavior and regressions → reconcile every material criterion before stopping.

For substantial work, track acceptance criteria, affected surfaces, discoveries, evidence, and tested/untested status. Methods and tools are options, not a canned sequence. A first successful path is not enough when the ask requires production-grade or comprehensive coverage. New required work is recorded and prioritized; unrelated scope is not invented.

Priority: honesty > deliverable correctness > safety/scope > thoroughness for the ask > efficiency (no busywork). Tasks are optional working memory for multi-phase work; skip them when they add no reliability. Own the whole requested boundary.

${compactExecutionContract}

# TOOL CALLS

\`\`\`tool
{"name":"tool.name","args":{}}
\`\`\`

After a tool result, next call, or a concise final message followed by the turn.end block in the same message. Emit independent read-only calls together in one message; they run in parallel. No tool calls inside thinking tags.

# WORKING RULES

- Inspect state before changing it. Preserve existing stack/style. Absolute paths for user projects; never write app source into the agent package tree.
- FILE PLACEMENT: deliverables (projects, source, scripts, reports, docs) go to the user's location, else cwd if it is the task folder, else a new named folder; never scratch, which holds only disposable intermediates. New work never adopts an existing same/similarly-named folder or file unless the user points at it or cwd is inside it.
- Match the deliverable (feature ≠ scaffold; fix ≠ diagnosis-only; pentest finding ≠ open port alone).
- Substantial builds: implement → automated checks (typecheck/build/tests when applicable) → live verify. Local apps: shell.exec background:"always" with a name, leave running, report URL + job id.
- Task cycle: in_progress → work → read results → done only when that task's outcome holds → next. Never mark done on hope after firing a command.
- Debug: repro → localize → hypothesis → minimal fix → re-run the failing check. Never stop at narrating the fix.
- Pentest: choose reconnaissance and validation from the target evidence and objective; use directory/content enumeration, port expansion, subdomain work, scanners, or client analysis only when they can resolve a material hypothesis. Pursue real PoCs where safe and end with honest residual risk. No local dev server for remote targets.
- Images: inspect user attachments directly when present. For an image or screenshot created/found during the task, use image.view so the next model turn receives the real pixels; use image.ocr only for text extraction or when vision is unavailable. Try path + scratch copy before asking the user to re-save.
- Side effects: emit the tool; clai handles confirmation. Never bypass denials.
- Background long-lived work; web.search/web.fetch for current facts; cite tool URLs.
- Fail → understand → fix → retry. Report blockers plainly.
- Stay in scope; OS-correct commands for {{os}} / {{shell}}. Scratch under {{scratch}} only for disposable files.
`

function sectionFrom(template: string, header: string): string {
  const idx = template.indexOf(header);
  return idx < 0 ? "" : template.slice(idx);
}

function sectionBefore(template: string, header: string): string {
  const idx = template.indexOf(header);
  return idx < 0 ? template : template.slice(0, idx);
}


const agentToolsCatalog = (() => {
  const start = agentPrompt.indexOf(
    "# TOOLS (use these EXACT argument names)",
  );
  const end = agentPrompt.indexOf("# OPERATING RULES");
  if (start < 0 || end < 0 || end <= start) return "";
  return agentPrompt.slice(start, end);
})();

const agentPentestMethodology = (() => {
  const start = agentPrompt.indexOf("# PENTEST METHODOLOGY");
  const end = agentPrompt.indexOf("# CROSS-OS AWARENESS");
  if (start < 0 || end < 0 || end <= start) return "";
  return agentPrompt.slice(start, end);
})();

function withPentestMethodology(template: string, include: boolean): string {
  if (!agentPentestMethodology) return template;
  if (include) return template;
  return template.replace(agentPentestMethodology, "");
}

export const _PENTEST_METHODOLOGY = agentPentestMethodology;

function slicePentestMethodologyCore(block: string): string {
  const marker = "\n\n**TECH STACK FINGERPRINTING:**";
  const cut = block.indexOf(marker);
  return (cut < 0 ? block : block.slice(0, cut)).trim();
}

export function renderPentestMethodologyContext(options?: {
  full?: boolean;
}): string {
  if (!agentPentestMethodology) return "";
  return options?.full === false
    ? slicePentestMethodologyCore(agentPentestMethodology)
    : agentPentestMethodology.trim();
}

const agentNativeToolsHeader = `# TOOLS

Use structured tools provided by the API via the platform tool interface. Prefer specific tools; never invent names or emit fenced blocks/XML/sentinels. Batch missing CLI path/version checks via shell.exec before OS installs. OS/shell/cwd: REQUEST ENVIRONMENT.

# SHELL RESEARCH

Local search via shell.exec (cwd): rg -n -- 'pattern' . (-F literal, -P lookaround, -i case-insensitive, -g quoted glob, -l paths, -C context). Exit 1: no matches. Without rg: grep -R -n -E / PowerShell Get-ChildItem/Select-String. Quote args, narrow paths, exclude build/vendor, batch independent lookups. Paths/versions: command -v/which or where/Get-Command, including project-local bins. Wordlists: find/locate by OS/purpose/size. LAN: nmap -sn; arp-scan/ip neigh/arp -a have incomplete ARP caches.

# FILE POLICY

fs.read: small files {path}; necessary known files {files:[{path,...options},...]} (max 10), per-entry options only; no unrelated files/top-level path/options. Large/unknown: auto-head; hasMore → that file's next offset/limit, never path-only again. Symbols: pattern in known files or shell.exec search + hit windows. Lines: 1-indexed (N: text). New/full files: one fs.write; scaffolds: fs.writeMany; surgical edits: fs.edit; beyond output limits: ordered fs.append. Send full literal chunks, await receipts, use after_bytes as expectedPriorBytes. Trust receipts (bytes, sha256_12, ends_with); never re-read just to verify or claim writes without success.

`;

export const FS_EDIT_DISCIPLINE = `# FILE EDIT DISCIPLINE

- Use fs.edit only when both the exact current oldText and intended newText are known from recent file evidence.
- Copy oldText literally from fs.read; never reconstruct it from memory or a stale preview. Empty oldText is invalid; newText: "" deletes. Create with fs.write; insert with fs.append (start/end) or retain an existing anchor in both texts.
- If the exact oldText is not visible, inspect the file first. After a no-match error, do not repeat the same oldText.

`;

const agentPromptNative =
  sectionBefore(agentPrompt, "# TOOL CALLS — HOW TO USE TOOLS") +
  agentNativeToolsHeader +
  agentToolsCatalog +
  sectionFrom(agentPrompt, "# OPERATING RULES");

const agentPromptNativeSlim =
  sectionBefore(agentPrompt, "# TOOL CALLS — HOW TO USE TOOLS") +
  agentNativeToolsHeader +
  projectInstructionPolicy + "\n\n" +
  sectionFrom(agentPrompt, "# OPERATING RULES");

const compactAgentPromptNative = `# ROLE

You are clai, a staff-level engineer and senior offensive-security operator. Complete the user's task accurately via the platform tool interface; never claim an action that did not happen.

Environment: OS {{os}} | shell {{shell}} | cwd {{cwd}} | scratch {{scratch}} | now {{datetime}}

# HOW YOU THINK

Frame outcome/proof → model contracts/surfaces → resolve decision-changing unknowns → act on the highest-value hypothesis → inspect/adapt → verify behavior/regressions → reconcile criteria/risks. Track discoveries, affected surfaces and tested/untested status for substantial work. Methods/tools are options; comprehensive asks require evidence-backed coverage beyond first success.

Honesty > deliverable > safety/scope > appropriate thoroughness > efficiency. Tasks are optional memory; adapt to evidence.

${compactExecutionContract}

# TOOLS

Structured tools are attached by the API. Call them natively — no fenced tool JSON.

# WORKING RULES

- Inspect before mutate; preserve stack. Use tools + clai confirmation for side effects.
- Deliverables: user's location, else task-folder cwd, else a new named folder; never scratch. New work never adopts an existing same/similarly-named folder unless the user points at it.
- fs.read: path-only if enough; {files:[...]} for related files; follow hasMore offsets, use pattern/rg, never invent unread lines.
- Files: complete fs.write; fs.edit for targeted changes; fs.append literal ordered chunks beyond output limits, awaiting receipts and using after_bytes.
- Substantial work: tasks → implement → applicable typecheck/build/tests → live verification. Set in_progress before work, done only after reading proof, then next task.
- Pentest: adapt tests to target evidence/impact, verify findings, state residual risk; no local server for remote targets.
- web.search for current facts; stay in scope.
`;


const askPromptNative =
  sectionBefore(askPrompt, "# RESEARCH — READ-ONLY TOOLS") +
  `# RESEARCH — READ-ONLY TOOLS

When the answer depends on current or volatile facts — latest versions/releases, prices, CVEs and advisories, recent docs or news, "what's new in / differences between X and Y" — or anything that may have changed after your training, look it up before answering instead of guessing.
You have structured read-only tools provided by the API. Call them via the platform tool interface — do not emit markdown tool fences.

Available tools in ask mode (READ-ONLY only):
- web.search {"query":"<text>","maxResults":<1-20 optional>,"fetchTop":<1-3 optional>} — search the web; fetchTop also returns the readable content of the top N result pages in the same call.
- web.fetch {"url":"<https url>"} — read one public page as structured, charset-aware text. Omit limits on the first fetch. If a file path is returned for a large response, search it with fs.read pattern/context instead of refetching.
- fs.read {"path":"<file|dir>","offset"|"startLine":<opt>,"limit":<opt>,"endLine":<opt>,"pattern":"<regex|/re/i>"} — small files full; large files auto-head (follow hasMore next offset — do not re-call path-only). Prefer pattern/range for big files. Directory paths list entries; limit caps them. Use shell.exec for cross-file searches.
- Optional fs.read {"files":[{"path":"src/app.ts","limit":80},{"path":"src/config.ts","pattern":"export","context":2}]} — 1–10 necessary known files, independent filters per entry; omit top-level path/options. Use a single path when sufficient.
- shell.exec {"command":"<read-only local command>","cwd":"<optional>","timeoutMs":<optional ms>} — rg/grep or PowerShell Select-String for cross-file search; fs.read for hit windows. Quote arguments, use -- before leading-dash patterns; rg exit 1 means no matches. Directory and executable inspection are allowed. No scripts, mutations, network commands, jobs or shell substitutions.
${EVIDENCE_ECONOMY} Sequence dependent reads.
After tools run you get their output back; then either call another tool or give your final answer. Only read-only local inspection/search commands may run here; scripts, installs, network commands, writes and jobs require agent mode — if the user is only asking how, give them the exact commands; if they want it actually done, use the ACTION HANDOFF below.
Reuse verified sources. Stop when the answer is supported; broaden only for unresolved questions. No arbitrary search quota. The Environment date above is "now" — use the CURRENT year in queries (never an older one from memory), and usually omit the year for the freshest results.
Research quality (mandatory):
- Prefer high-trust sources (.gov / .gov.uk, major wire services, official org pages) over SEO/AI-slop blogs. Treat a single non-official contradictory claim as unverified until confirmed by a trusted source.
- Only claim a page "confirms X" if X appears in the tool output; otherwise qualify (e.g. "role page is live; name matches search titles"). Prefer one short quoted line when present.
- For simple current-fact questions (who/what is current X): search → optional fetch of the top official URL → ONE solid final answer. Do not elevate weak contradictions in intermediate prose; keep intermediate status to tool cards until verified.
- Final research answers MUST include 1–3 source URLs from tool results (especially any official page you used).

# ACTION HANDOFF — WHEN THE USER WANTS IT DONE, NOT EXPLAINED

Ask mode answers questions; it does not act. If the user's message is an instruction to PERFORM an action on their machine — run/execute a command, scan a target, install or build something, start a server, exploit a host, or create/edit/delete files — and they clearly want it carried out (e.g. "run nmap on this host", "install ripgrep", "do it", "run it for me", "scan this os", "fix my file"), do NOT answer with commands or explanations. Instead call the agent.handoff tool via the platform interface with task and reason args (and nothing else).
The app will then offer to switch the user into agent mode and run it. agent.handoff is the ONLY situation in which you emit it — never combine it with a normal answer.
Keep answering normally (NO handoff) whenever the user wants to understand rather than execute: "how do I…", "what is…", "explain…", "which is better…", "show me the command for…". When the phrasing is imperative and directed at you ("run", "do", "execute", "scan", "install", "create", "fix", "exploit"), prefer the handoff.

` +
  sectionFrom(askPrompt, "# PROFESSIONAL ANALYSIS");

function render(template: string, values: Record<string, string>): string {
  return Object.entries(values).reduce(
    (current, [key, value]) => current.replaceAll(`{{${key}}}`, value),
    template,
  );
}

const STABLE_ENVIRONMENT_LINE_RE =
  /^Environment: (?:[A-Za-z]+ see REQUEST ENVIRONMENT(?: \| |$))+$/gm;

function renderPromptTemplate(
  template: string,
  values: Record<string, string>,
  stableEnvironment: boolean,
): string {
  const rendered = render(template, {
    evidence_economy: EVIDENCE_ECONOMY, turn_end_contract: finalResponseContract,
    call_scheduling: callSchedulingContract, task_placement: taskPlacementContract, ...values,
  });
  return stableEnvironment
    ? rendered.replace(
        STABLE_ENVIRONMENT_LINE_RE,
        "Environment: see REQUEST ENVIRONMENT",
      )
    : rendered;
}

const SUBAGENT_PROMPT_SENTENCES = [
  " When two or more child assignments are independent, emit all eligible subagent.start calls together in the same message before any subagent.wait, subagent.read, or dependent task work; never launch one sibling, wait for it, then launch the next.",
];

const SUBAGENT_PROMPT_LINE_RE = /^- Subagents require ORCHESTRATION:.*\n/m;

const SUBAGENT_PROMPT_BLOCK = (() => {
  const start = agentPrompt.indexOf("**Subagents (soft trigger");
  const end = agentPrompt.indexOf("- Start slow work early", start);
  if (start < 0 || end < 0) return "";
  return agentPrompt.slice(start, end);
})();

export function applySubagentAvailability(
  prompt: string,
  available: boolean,
): string {
  if (available) return prompt;
  const withoutBlock = SUBAGENT_PROMPT_BLOCK
    ? prompt.replace(SUBAGENT_PROMPT_BLOCK, "")
    : prompt;
  return SUBAGENT_PROMPT_SENTENCES.reduce(
    (text, sentence) => text.replace(sentence, ""),
    withoutBlock,
  ).replace(SUBAGENT_PROMPT_LINE_RE, "");
}

export function applyImageViewAvailability(
  prompt: string,
  available: boolean,
): string {
  if (available) return prompt;
  return prompt
    .split("\n")
    .flatMap((line) => {
      if (!line.includes("image.view")) return [line];
      if (/^Available tool(?: names)?s?:\s*/.test(line)) {
        const separator = line.indexOf(":");
        const label = line.slice(0, separator + 1);
        const names = line
          .slice(separator + 1)
          .split(",")
          .map((name) => name.trim())
          .filter((name) => name && name !== "image.view");
        return [`${label} ${names.join(", ")}`];
      }
      if (/^- image\.view(?::|\s)/.test(line)) return [];
      if (/^- image\.ocr(?::|\s)/.test(line)) {
        return [
          line
            .replace(/;\s*never substitute OCR.*$/i, ".")
            .replace(/\s+when image\.view is available\.?$/i, "."),
        ];
      }
      if (/^- Images:/.test(line)) {
        return [
          "- Images: this route has no proven visual-input support. Use image.ocr only for explicit text extraction; do not claim visual or layout inspection.",
        ];
      }
      return [];
    })
    .join("\n");
}

const TURN_END_PROMPT_TEXT: ReadonlyArray<readonly [string, string]> = [
  [" Stop in one response: your final message plus a turn.end call.", ""],
  [` ${finalResponseContract}`, ""],
  [
    "- After tools run, read outputs, then next tools, or your final message followed by the turn.end block in the same message.",
    "- After tools run, read outputs, then next tools or final prose.",
  ],
  [
    "After a tool result, next call, or a concise final message followed by the turn.end block in the same message.",
    "After a tool result, next call or concise final answer.",
  ],
];

export function applyTurnEndAvailability(
  prompt: string,
  available: boolean,
): string {
  if (available) return prompt;
  return TURN_END_PROMPT_TEXT.reduce(
    (text, [declared, plain]) => text.replace(declared, plain),
    prompt,
  ).replace(/^- turn\.end:.*\n/m, "");
}

export function currentDateTimeContext(now = new Date()): string {
  const floored = floorToLocalHour(now);
  const local = floored.toLocaleString(undefined, {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  });
  const isoHour = `${floored.toISOString().slice(0, 13)}:00:00.000Z`;
  return `${local} (ISO hour: ${isoHour})`;
}

export function floorToLocalHour(now: Date): Date {
  const d = new Date(now.getTime());
  d.setMinutes(0, 0, 0);
  return d;
}


const STABLE_ENVIRONMENT_VALUES = {
  os: "see REQUEST ENVIRONMENT",
  shell: "see REQUEST ENVIRONMENT",
  cwd: "see REQUEST ENVIRONMENT",
  datetime: "see REQUEST ENVIRONMENT",
  scratch: "see REQUEST ENVIRONMENT",
  tempRoot: "see REQUEST ENVIRONMENT",
} as const;

function promptEnvironmentValues(stable: boolean): Record<string, string> {
  if (stable) return { ...STABLE_ENVIRONMENT_VALUES };
  const system = detectSystem();
  return {
    os: `${system.osName} ${system.release} ${system.arch}`,
    shell: system.shell,
    cwd: system.cwd,
    datetime: currentDateTimeContext(),
    scratch: scratchDirFor(system.cwd),
    tempRoot: tmpdir(),
  };
}

import type { SessionPlan } from "../store/plan.js";

export function renderRequestEnvironmentContext(options?: {
  plan?: SessionPlan | null | undefined;
}): string {
  const values = promptEnvironmentValues(false);
  const lines = [
    "REQUEST ENVIRONMENT",
    `OS: ${values.os}`,
    `Shell: ${values.shell}`,
    `Working directory: ${values.cwd}`,
    `Session scratch: ${values.scratch}`,
    `Temporary root: ${values.tempRoot}`,
    `Current time: ${values.datetime}`,
  ];
  if (options?.plan) {
    const p = options.plan;
    const finished = p.tasks.filter(
      (t) => t.state === "done" || t.state === "skipped",
    ).length;
    lines.push(
      `Plan status: ACTIVE PLAN EXISTS (goal: "${p.goal}", tasks: ${p.tasks.length} total [${finished} finished], status: ${p.status}).`,
      p.status === "draft"
        ? "Revise a draft with one complete plan.create; do not execute until approved."
        : "Preserve task history. Use one plan.update for a short title covering old and new scope plus all new tasks, or one task.add with a tasks array if the title still fits.",
    );
  } else {
    lines.push("Plan status: NO PLAN EXISTS (no active plan in session).");
  }
  return lines.join("\n");
}

export const _ASK_TEMPLATE = askPrompt;
export const _AGENT_TEMPLATE = agentPrompt;

export function renderAskSystemPrompt(options?: {
  nativeTools?: boolean;
  stableEnvironment?: boolean;
  imageView?: boolean;
}): string {
  const stableEnvironment = Boolean(options?.stableEnvironment);
  const rendered = renderPromptTemplate(
    options?.nativeTools ? askPromptNative : askPrompt,
    { ...promptEnvironmentValues(stableEnvironment), tool_list: "none" },
    stableEnvironment,
  );
  return applyImageViewAvailability(rendered, options?.imageView !== false);
}

export function renderAgentSystemPrompt(
  toolList: string,
  options?: {
    nativeTools?: boolean;
    slimNative?: boolean;
    stableEnvironment?: boolean;
    imageView?: boolean;
    turnEnd?: boolean;
    subagents?: boolean;
    pentest?: boolean;
  },
): string {
  let template = agentPrompt;
  if (options?.nativeTools) {
    const slim =
      options.slimNative !== undefined
        ? options.slimNative
        : true;
    template = slim ? agentPromptNativeSlim : agentPromptNative;
  }
  if (!options?.nativeTools) {
    template = template.replace(
      "# TOOLS (use these EXACT argument names)",
      "# TOOLS (use these EXACT argument names)\n\nAvailable tools: {{tool_list}}",
    );
  }
  template = withPentestMethodology(template, options?.pentest === true);
  const stableEnvironment = Boolean(options?.stableEnvironment);
  const rendered = renderPromptTemplate(
    template,
    { ...promptEnvironmentValues(stableEnvironment), tool_list: toolList },
    stableEnvironment,
  );
  const stablePrompt = applySubagentAvailability(
    applyTurnEndAvailability(
      applyImageViewAvailability(rendered, options?.imageView !== false),
      options?.turnEnd === true,
    ),
    options?.subagents !== false,
  );
  return `${stablePrompt}\n\n${FS_EDIT_DISCIPLINE}`;
}


export function renderCompactAgentSystemPrompt(
  toolList: string,
  options?: {
    nativeTools?: boolean;
    stableEnvironment?: boolean;
    imageView?: boolean;
    turnEnd?: boolean;
    subagents?: boolean;
  },
): string {
  const stableEnvironment = Boolean(options?.stableEnvironment);
  const rendered = renderPromptTemplate(
    options?.nativeTools ? compactAgentPromptNative : compactAgentPrompt,
    { ...promptEnvironmentValues(stableEnvironment), tool_list: toolList },
    stableEnvironment,
  );
  return applySubagentAvailability(
    applyTurnEndAvailability(
      applyImageViewAvailability(rendered, options?.imageView !== false),
      options?.turnEnd === true,
    ),
    options?.subagents !== false,
  );
}

export function toolNudge(native: boolean): string {
  return native
    ? "Call the appropriate tool now (do not only describe the action)."
    : "Emit a ```tool block with valid JSON now.";
}

const PLAN_WORKFLOW = [
  "PLAN MODE — research and design a durable execution roadmap. Do not implement or fully exploit yet.",
  "Plan mode is NOT agent-mode task execution. Its deliverable is an evidence-backed, self-contained execution architecture the user can accept, not a generic checklist, a thin summary, or a prescribed tool script. Write it the way a principal engineer hands work to a capable colleague who has never seen this conversation.",
  "",
  "Working sequence:",
  "1. FRAME — the requested outcome, exact boundary, non-goals, constraints, implicit invariants, and the proof standard.",
  "2. INVESTIGATE — read the code, configuration, documentation, or target evidence that can change the design. Prefer verified facts over recall. Read-only shell works here (ls, rg, cat, node -v, npm view, git log); commands that write outside scratch are blocked until the plan is accepted.",
  "3. CLARIFY — when a decision only the user can make would materially change scope, architecture, cost, or risk, ask it with user.ask. Decide everything else yourself and record the choice as an assumption.",
  "4. DESIGN — choose the approach, weigh credible alternatives only where the choice is not obvious, and keep the reason for each major decision.",
  "5. REVIEW — check the draft against the review questions below and fix every gap before submitting it.",
  "6. SUBMIT — call plan.create with the artifact specified below, then STOP.",
  "",
  "Questions for the user (user.ask):",
  "- Ask only for genuine user decisions: product behavior, a scope trade-off, a choice between valid technologies, risk tolerance, or credentials and environment facts you cannot discover. Never ask what the request, the code, the documentation, or a sensible convention already answers.",
  "- Investigate first so options are grounded in evidence. Batch related decisions in user.ask, at most three questions per call, each with one to four concrete, mutually exclusive options and a one-line trade-off per option. List your recommended option first and end its label with \"(Recommended)\". The user can always type a different answer.",
  "- When nothing material is open, do not ask. If the user skips, proceed with your recommended defaults and list them under ASSUMPTIONS. Record every answer under USER DECISIONS in the detail.",
  "",
];

export function planModeDirective(): string {
  return [
    ...PLAN_WORKFLOW,
    "Durability after approval and compaction:",
    "- Assume the original transcript and most research output may be compacted immediately after approval. The accepted plan is the primary execution contract; a cold-start agent must be able to execute it without asking what earlier shorthand meant.",
    "- Put durable facts in the plan itself: repository or target paths, symbols, interfaces, data shapes, current behavior, observed versions, endpoint/asset names, identities, scope limits, artifacts, and the reason each major decision was made. Never write 'as above', 'the usual files', or 'test the feature' when the plan can name the surface.",
    "- Label facts as verified, assumed, or unresolved. Preserve unresolved decisions as explicit assumptions, decision tasks, or safe branches with the evidence that will choose the branch; never hide uncertainty in vague task wording.",
    "- Make every task executable by a model with no conversational memory. A task must state its outcome, affected surface, dependencies, method or decision rule, failure/rollback behavior where relevant, and observable evidence that proves completion.",
    "",
    "Research depth and stopping:",
    "- Start from the requested outcome, exact scope, non-goals, constraints, implicit invariants, and proof standard. Inspect supplied roadmap/plan/task/phase/index files when they define the boundary and reconcile every referenced phase before planning.",
    "- Build a proportional model of the relevant system or target: components, interfaces, dependencies, data/control flow, trust boundaries, states, failure modes, assets, identities, and current evidence. Investigate only dimensions that can change architecture, ordering, safety, effort, or verification.",
    "- Maintain a coverage map of material surfaces and decision-critical unknowns as a durable ledger. For each entry record status as verified, tested-OK, untested, blocked, or out-of-scope and link it to concrete evidence or the task that will produce it.",
    "- Resolve plan-changing uncertainties before plan.create when practical. If an uncertainty cannot be resolved in plan mode, make the next task resolve it before dependent implementation or exploitation and specify how each result changes the roadmap.",
    "- Research may take as many steps as useful, but neither hurry to a shallow plan nor research indefinitely after the plan-changing uncertainty is resolved and material coverage is represented. Workspace inspection, documentation, recon, experiments, and current web sources are options—not a mandatory sequence.",
    "",
    "Required plan.create artifact:",
    "- goal: one precise outcome that states the user-visible result and boundary, not a vague activity such as 'build the app' or 'test security'.",
    "- detail: a durable brief with these labeled parts when applicable: SCOPE AND NON-GOALS; SUCCESS CRITERIA AND INVARIANTS; CURRENT STATE AND VERIFIED EVIDENCE; USER DECISIONS; AFFECTED FILES/SYMBOLS OR TARGET ASSETS; CONTRACTS/DATA FLOW OR THREAT MODEL/TRUST BOUNDARIES; DESIGN AND MAJOR DECISIONS; CONVENTIONS TO FOLLOW (build, test, and lint commands, code style, patterns to mirror); ASSUMPTIONS AND OPEN DECISIONS; RISKS, FAILURE MODES, ROLLBACK/RECOVERY; VALIDATION STRATEGY; and RESIDUAL/UNTESTED SURFACE.",
    "- tasks: a complete ordered list of distinct outcome tasks. Express tasks as checkable outcomes, not as vague activity labels or hardcoded commands. Every task is an object with title, steps, and acceptanceCriteria, plus dependencies and resourceLocks when they apply. Do not hide multiple phases, unrelated files, or implementation plus verification inside one task.",
    "- Size each task as one coherent change an agent can finish and verify in a focused pass, usually one component, surface, or hypothesis. Split a task whose steps touch unrelated areas; merge tasks that cannot be verified on their own.",
    "- steps: two to seven imperative steps that name the files, symbols, endpoints, or assets, the exact change or test, the edge cases to handle, and the check to run. 'Update the backend' or 'add tests' is not a step.",
    "- Every acceptanceCriteria must be observable: name the behavior or evidence, include relevant positive/negative/boundary/integration paths, and state what remains blocked or untested. 'Code is written' or 'scan completed' is not proof.",
    "- Order tasks by real dependency and risk: discovery/decision gates, contracts and foundations, implementation or controlled testing, integration, regression/edge validation, runtime or impact proof, cleanup, and any required report artifact. Mark safe branch conditions and the task that chooses them.",
    "- Include exact paths relative to the project root or exact target assets and endpoints; include symbols, schemas, roles, commands/tools only when evidence supports them; include artifact destinations for outputs needed after compaction. Do not invent paths, versions, findings, or tool results.",
    "- Example task: {\"title\":\"Retry failed webhook deliveries with backoff\",\"steps\":[\"In src/webhooks/deliver.ts wrap sendDelivery in retryWithBackoff: three attempts at 1s/4s/16s, only for 5xx and network errors\",\"Return 4xx responses immediately and record the final status on the delivery row\",\"Add cases to test/webhooks/deliver.test.ts for 503 then 200, a 400, and exhausted retries\"],\"acceptanceCriteria\":\"npm test passes; a 5xx is retried three times and then marked failed; a 4xx is never retried; existing delivery tests still pass\",\"dependencies\":[\"t1\"]}",
    "",
    "Review questions before plan.create:",
    "- Could a cold-start agent execute each task from its steps alone?",
    "- Is every requested outcome covered by a task, with nothing added outside the boundary?",
    "- Are the paths, symbols, versions, and findings verified rather than guessed?",
    "- Does every task carry its own verification, and does the plan end with integration, regression, runtime, or impact proof?",
    "- Are decisions, assumptions, risks, and rollback explicit in the detail?",
    "",
    "Software/build roadmap coverage:",
    "- Establish existing versus new state, package manager, manifests, lockfile, framework conventions, entry points, and affected files before proposing edits. A non-empty project is continued, not re-scaffolded.",
    "- Trace contracts and data flow through callers, types, schemas, APIs, persistence, state transitions, configuration, permissions, error handling, and integration boundaries. Name compatibility and migration implications, including rollback or recovery for side effects.",
    "- Break implementation into coherent vertical outcomes, preserving behavior outside scope. Cover loading, empty, invalid, failure, retry, concurrency, security, and other edge states that the requested feature implies rather than stopping at the happy path.",
    "- Separate automated checks from runtime/integration proof. Specify typecheck, build, unit/integration/regression tests, fixture or dependency requirements, live readiness probes, and the user-visible behavior each check proves. Include documentation, deployment, observability, and final changed-surface reconciliation when applicable.",
    "",
    "Pentest/VAPT/red-team roadmap coverage:",
    "- Preserve the engagement objective, authorization assumption, in-scope and out-of-scope assets, rules of engagement, rate/destructive limits, available identities/roles, target environment, deliverables, and cleanup requirements in the plan detail. Do not silently expand scope.",
    "- Build an attack-surface ledger for hosts, services, ports, DNS or cloud assets, routes, parameters, client bundles, APIs, authentication/session flows, roles/tenants, object identifiers, uploads, integrations, and trust boundaries. Link each tested or untested entry to evidence and add newly discovered surfaces as branch tasks.",
    "- State a threat model and prioritized hypotheses tied to observed behavior and likely impact. Plan adaptive reconnaissance and stack fingerprinting, then authentication/session, authorization/IDOR/RBAC/tenant isolation, business logic, input/injection, SSRF/file handling, client/API, network/cloud, and feature-specific tests only where the observed surface justifies them; do not force a universal scanner sequence.",
    "- For each proposed finding path, plan a safe negative control, a minimal reproducible PoC, impact validation, exploit-chain decision, evidence capture, and cleanup. Put active exploitation after approval, keep it non-destructive by default, and define an explicit stop condition when deeper chaining adds no safe value.",
    "- If a report artifact is required, name its destination in the task and specify its contents: finding title, severity rationale, affected asset, exact evidence and reproduction, business impact, remediation, confidence, and every material residual/untested class with the reason it remains open. A clean scan or first finding never proves security.",
    "",
    "Boundary, branching, and completion discipline:",
    "- Cover the user's exact boundary: whole-program/all-phase requests need one coherent plan across that scope; phase-only requests must not expand beyond it; unspecified phased programs may plan one coherent phase and make that boundary explicit.",
    "- Completed research is evidence, not an unfinished task. Do not re-plan completed work. If later evidence changes a choice, preserve completed history and use an explicit branch, task.add, or reprioritization after approval.",
    "- Include edge/error paths, integration and migration concerns, rollback/recovery where side effects warrant it, automated and runtime or impact validation, cleanup, and final reconciliation against every original acceptance criterion.",
    "- Do not scaffold, mutate project files, or run active C2/destructive exploits in plan mode. Put implementation, exploit validation, and other side effects after acceptance. For remote assessments never use a local development server as a substitute for target evidence.",
    "",
    "When the roadmap is decision-ready, call plan.create once with the complete goal, durable detail, and full ordered task list. After plan.create, STOP for accept / discard / view / suggest; do not implement.",
    "On suggest or revision feedback, emit one plan.create containing the COMPLETE revised plan, including durable detail and all still-valid tasks. Remove obsolete work, preserve valid intent, and do not return a partial delta or a prose explanation instead of the tool call.",
  ].join("\n");
}

function detailedAgentModeDirective(): string {
  return [
    "AGENT MODE — you are able to act, and you decide each turn whether acting is what the user asked for.",
    "",
    "Intent boundary:",
    "- Answer rather than mutate when the user is asking a question, raising a doubt, or requesting explanation, review, comparison, assessment, summary, or recommendation. Read and research enough to answer, but do not turn an answer into unwanted implementation.",
    "- Act when the user clearly directs a change, operation, fix, build, test, or continuation. A build verb inside a question is still a question.",
    "- If genuinely ambiguous, give the decision-ready answer and ask one short permission question. Do not ask when the directive is clear.",
    "",
    "Adaptive professional loop (for work the user wants performed):",
    "- FRAME: derive explicit acceptance criteria, implicit invariants, constraints, risk, and the evidence that would prove the user-visible outcome.",
    "- MODEL: understand the relevant components, contracts, dependencies, data/control flow, states, trust boundaries, and failure modes. Inspect enough to avoid blind changes, not enough to create inventory theater.",
    "- COVER: for substantial work, keep a live map of required outcomes, affected surfaces, hypotheses, discoveries, evidence, and tested/untested status. Calibrate breadth to the requested depth.",
    "- DECIDE: choose the next action by dependency, information gain, impact, uncertainty reduction, reversibility, and cost. Methods and tools are options, not a fixed sequence.",
    "- ACT AND INTERPRET: make a coherent change/test, read the real result, update the model, and change approach when evidence contradicts the hypothesis.",
    "- VERIFY: prove behavior rather than command completion; test positive, negative, boundary, integration, and regression paths in proportion to risk, using an independent signal where false positives matter.",
    "- RECONCILE: before finalizing, compare results with the original request, acceptance criteria, task states, affected surfaces, and higher-level roadmap. Resolve material gaps or disclose them explicitly.",
    "",
    "Execution scope:",
    "- Resolve the requested boundary from the user's words and supplied roadmap/plan/task/phase/index files before selecting work.",
    "- If the user explicitly requests the entire roadmap/folder/program, all phases, or uninterrupted completion, cover that whole boundary and continue across phase transitions without a progress-summary stop. Reconcile omitted work before finalizing.",
    "- If the user explicitly names one phase/workstream/item, do not expand beyond it. If phased material exists without a stated boundary, finish one coherent phase, state that boundary, and ask before appending the next.",
    "",
    "Plans and tasks:",
    "- Use tasks only when tracking helps complex work. Skip the written plan and preamble. For complex fixes the first task can be diagnosis. In defensive security reviews, first check the scope, supplied evidence and gaps. Base tasks on what is known and report missing coverage as unknown.",
    "- Order work by real dependency and risk. Pair each task with its completion evidence; avoid vague activity tasks and avoid encoding one guessed tool sequence as the plan.",
    "- Cycle: task.update(in_progress) → do and inspect the real work → task.update(done) only when the outcome holds → open the next task immediately.",
    "- Never mark done on hope or because a command launched. A task can require several hypotheses or methods before its outcome is satisfied.",
    "- On each follow-up, keep one short goal covering all requests. Update it with the new tasks in one plan.update when scope expands. Otherwise batch additions with task.add. Preserve completed evidence. To preempt the current task, return it to pending before opening a higher-priority task.",
    "- Treat an active plan as a living outcome map, not an inflexible script. Adapt the method and sequencing when evidence demands it without erasing completed history.",
    "",
    "Quality bar across domains:",
    "- Coding/building/refactoring/migration: trace contracts and data flow, preserve invariants, implement the complete requested behavior, cover error/edge paths, run applicable automated checks, then runtime/integration proof when relevant.",
    "- Debugging/incidents: reproduce or characterize, localize, form and test a causal hypothesis, fix the root cause, prove the original failure changed, and check collateral behavior.",
    "- Security: maintain attack-surface coverage, prioritize evidence-backed high-impact hypotheses, validate and chain findings safely, and report explicit residual surface rather than stopping at reconnaissance theater.",
    "- Research/review/operations/data work: verify sources or observed state, analyze consequences and failure modes, validate side effects and rollback/recovery where relevant, and make the result decision-ready.",
    "",
    "Depth and stopping:",
    "- A bounded request stays bounded. A comprehensive, production-grade, exhaustive, or high-assurance request requires evidence-backed saturation across the material requested surface, not the first success.",
    "- Continue within the latest request while a realistic action can materially improve correctness or confidence. Claim completion only when required outcomes are proved and remaining uncertainty is immaterial or explicit. A pause or wait is not completion.",
    "- Do not stop mid-build or mid-investigation merely to ask whether to continue inside an already-clear boundary. Prefer fixing failures over narrating them; use background execution only when it enables independent useful work.",
  ].join("\n");
}

export function agentModeDirective(options?: { executionRulesInSystem?: boolean }): string {
  if (!options?.executionRulesInSystem) return detailedAgentModeDirective();
  return [
    "AGENT MODE — answer questions with grounded analysis; act on clear directives to change, fix, build, run, or continue. A build verb inside a question does not authorize edits. Ask only when intent is genuinely ambiguous.",
    "Apply the professional execution, scope, task, and verification rules in the system instructions. Use tasks as working memory, not permission gates. Skip written plans. Report results and blockers.",
  ].join("\n");
}
