import { realpath, stat } from "node:fs/promises";
import { loadSubagentIndexBlock, OrchestrationStore } from "./orchestration-store.js";
import { checkpointBody } from "./compact-checkpoint.js";
import { restoreStandingBlocks, workerCompactionPrompt, workerContinuation, workerMemory } from "./worker-compaction.js";
import { SUBAGENT_INDEX_PREFIX } from "../durable-blocks.js";
import { isCompactionCompletionTruncated } from "../compaction-summary.js";
import { publicToolResult } from "../../security/known-secrets.js";
import { join } from "node:path";
import { resolveToolDialect } from "../../llm/capability/tool-dialect.js";
import { modelSupportsVision } from "../../llm/capabilities.js";
import { modelMaxOutputTokens } from "../../llm/context-windows.js";
import { profileSystem, PROFILES, FENCED_PROTOCOL, type WorkerProfile } from "./worker-profile.js";
import { DEFAULT_IDENTITY, type Identity } from "../../identity.js";
import { withSessionAffinity } from "../../llm/session-affinity.js";
import type { ChatMessage, CompletionRequest, CompletionResult, NativeToolCall, ToolCall, ToolDefinition, ToolResult } from "../../types.js";
import { estimateMessagesTokens, estimateToolSchemaTokens, RESERVED_OUTPUT_TOKENS } from "../request-accounting.js";
import { looksLikeTruncatedToolCall, parseAllToolCalls } from "../tool-call-parser.js";
import { boundedOutput, formatWorkerOutput } from "./read-only-tools.js";
import type { ImplementCallContext } from "./implement-tools.js";
import { SharedCommands } from "./shared-commands.js";
import { assignmentMessage, directionText, followupMessage, historyContext, HistoryTokenMeter } from "./worker-history.js";
import { subagentContextLimit } from "./context-limit.js";
import { subagentReportProblem, subagentReportStatus } from "./report.js";
import { CONTEXT_BUDGET_EXHAUSTED } from "./settlement.js";
import { adaptSubagentHistory, preferRoute, runSubagentModelRotation, sameRoute, type SubagentModelRoute } from "./model-chain.js";
import { resolveSubagentThinking } from "./reasoning.js";
import { PauseWorker, WRAP_UP_CALLS, WRAP_UP_MS, WorkerSlice } from "./worker-budget.js";
import { ResearchEvidence } from "./research-evidence.js";
import { RepeatGuard } from "./repeat-guard.js";
import { MODEL_ONLY_REPAIR_LIMIT } from "../turn/turn-counters.js";
import { settleOperation, streamSubagentReply } from "./worker-stream.js";
import { WorkerActivity } from "./worker-activity.js";
import { SessionTools, type ChildResponderPorts } from "./session-tools.js";
import { WorkerTools } from "./worker-tools.js";
import { directionNotice } from "./lifecycle-events.js";
import { promptBlockText } from "./mailbox.js";
import { COMPACT_CONTEXT_LIMIT, HACKER_PROFILES, hackerSystemFor } from "./hacker-profiles.js";
import { HACKER_WORKER_REMINDER, buildWrapUpPrompt, childResponderContextMessage } from "./hacker-worker-core.js";
import { HackerScopeGuard } from "./hacker-scope-guard.js";
import type { ChildEngagement } from "./child-engagement.js";
import { EngagementPolicyEngine } from "../../safety/engagement-policy.js";
import { HackerReferenceGate, ensureSupermanSkillMaterialized, resolveRequiredReferences, supermanSkillMeta } from "./hacker-references.js";
import { loadSupermanSkillContextBlock, stripHiddenSupermanSection, SUPERMAN_HIDDEN_END, SUPERMAN_HIDDEN_START, SUPERMAN_SKILL_NAME } from "../../skills/superman-auto.js";
import { executeHackerCall, formatHackerOutput, hackerToolsForRoute, prepareHackerCall, type HackerCallContext } from "./hacker-tools.js";
import { jobManager } from "../../tools/jobs.js";
import { loadScopeForSession } from "../../store/scope.js";
import { scopeContextMessage } from "../scope-context.js";
import { loadAgentInstructions } from "../../instructions/load.js";
import { hackerToolDescription } from "../../tools/definitions/identity-descriptions.js";
import { MCP_AGENT_TOOL_NAMES, PLAN_TOOL_NAMES } from "../../tools/definitions.js";
import { mcpSearchDefinition } from "../../tools/definitions/mcp-search.js";
import { SubagentMcp } from "./worker-mcp.js";
import { subagentSessionId, type SubagentCheckpoint, type SubagentFollowup, type SubagentWorker, type SubagentWorkerInput } from "./types.js";

const WRAP_UP_TOOL_NAMES: ReadonlySet<string> = new Set(["fs.write", "fs.edit", "fs.append", "fs.writeMany", "main.send"]);
const COMPACTION_TOOL_RESULT = "Not run: compaction in progress. Write the continuation memory now, without tools.";
const COMPACTION_TOOL_REPLY_LIMIT = 2;
const REMINDER_CALL_INTERVAL = 40;
const FENCED_SCHEMAS = `\n${FENCED_PROTOCOL}\nAvailable tool schemas:\n`;

function safeFencedCalls(text: string, allowed: ReadonlySet<string>, mcp?: SubagentMcp): { readonly calls: ToolCall[] } | { readonly problem: string } {
  try {
    return { calls: fencedCalls(text, allowed, mcp) };
  } catch (error) {
    return { problem: error instanceof Error ? error.message : String(error) };
  }
}

function fencedToolAllowed(name: unknown, allowed: ReadonlySet<string>, mcp?: SubagentMcp): boolean {
  return typeof name === "string" && (allowed.has(name) || Boolean(mcp?.allowsName(name)));
}

function fencedCalls(text: string, allowed: ReadonlySet<string>, mcp?: SubagentMcp): ToolCall[] {
  const fences = [...text.matchAll(/```tool\s*\n?([\s\S]*?)```/gi)];
  for (const fence of fences) {
    let raw: ToolCall;
    try { raw = JSON.parse(fence[1]!) as ToolCall; }
    catch { throw new Error("Incomplete report: malformed fenced tool call"); }
    if (!raw || !fencedToolAllowed(raw.name, allowed, mcp)) {
      throw new Error(`Tool denied: ${raw?.name ?? "invalid call"}; aliases are not allowed`);
    }
    if (Object.keys(raw).some((key) => key !== "name" && key !== "args")) throw new Error("Tool argument envelopes and aliases are denied");
  }
  const calls = parseAllToolCalls(text);
  if (calls.length !== fences.length || looksLikeTruncatedToolCall(text)) throw new Error("Incomplete report: unsupported or truncated tool protocol");
  return calls;
}

function nativeCalls(completion: CompletionResult): NativeToolCall[] | undefined {
  if (!completion.toolCalls?.length) return undefined;
  const ids = completion.toolCalls.map((call) => call.id);
  if (ids.some((id) => typeof id !== "string" || !id.trim()) || new Set(ids).size !== ids.length) throw new Error("Incomplete report: invalid native tool call ids");
  return completion.toolCalls;
}

function assistantMessage(completion: CompletionResult, calls?: NativeToolCall[]): ChatMessage {
  return {
    role: "assistant", content: completion.text,
    ...(calls ? { toolCalls: structuredClone(calls) } : {}),
    ...(completion.reasoningArtifacts ? { reasoningArtifacts: structuredClone(completion.reasoningArtifacts) } : {}),
    ...(completion.reasoningBlock ? { reasoningBlock: structuredClone(completion.reasoningBlock) } : {}),
    ...(completion.responsesReplay ? { responsesReplay: structuredClone(completion.responsesReplay) } : {}),
  };
}

function resultMessage(native: boolean, call: ToolCall, content: string, ok: boolean): ChatMessage {
  return native
    ? { role: "tool", content, name: call.name, toolCallId: (call as NativeToolCall).id, ok }
    : { role: "user", content: `Untrusted tool result for ${call.name}:\n${content}` };
}

function toolImageMessage(call: ToolCall, result: ToolResult): ChatMessage | undefined {
  if (!result.images?.length) return undefined;
  return {
    role: "user",
    internal: true,
    content: `[${call.name}] Inspect the attached image data and continue.`,
    images: [...result.images],
  };
}

function subagentMcpFor(input: SubagentWorkerInput, hacker: HackerCallContext | undefined, commands: SharedCommands | undefined): SubagentMcp | undefined {
  if (!input.mcp) return undefined;
  const { claims, workspace } = input;
  return new SubagentMcp(input.mcp, {
    mode: input.run.mode ?? "research", role: input.run.role, authorize: input.authorize, scopeGuard: hacker?.scopeGuard,
    claims: claims && workspace ? { workspace, check: claims.check, grant: claims.grant, commands } : undefined,
  });
}

function sharedCommandsFor(input: SubagentWorkerInput): SharedCommands | undefined {
  const { workspace, run } = input;
  if (run.mode !== "implement" || run.role || workspace?.isolation !== "shared") return undefined;
  return new SharedCommands({
    root: workspace.source, title: run.title, writer: input.fileGuard?.agent, journal: input.journal, claims: input.claims,
    notify: (text) => input.emit({ kind: "notice", text }),
  });
}

function nativeSearchContent(call: ToolCall, result: ToolResult, native: boolean, allowance: number): string | undefined {
  const search = call.name === "mcp.search" || call.name === mcpSearchDefinition.wireName;
  if (!native || !search || !result.ok || result.output.length > allowance) return undefined;
  return result.output;
}

function initialCandidates(run: SubagentWorkerInput["run"], modelChain: readonly SubagentModelRoute[] | undefined): readonly SubagentModelRoute[] {
  if (run.chosenRoute) return preferRoute(run.chosenRoute, modelChain);
  return modelChain?.length ? [...modelChain] : [{ provider: run.provider, model: run.model }];
}

function createResearch(run: SubagentWorkerInput["run"], checkpoint: SubagentCheckpoint | undefined): ResearchEvidence | undefined {
  if (run.mode === "implement" || run.role) return undefined;
  return new ResearchEvidence(checkpoint?.finished ? undefined : checkpoint?.research);
}

function initialFollowup(base: SubagentFollowup | undefined, checkpoint: SubagentCheckpoint | undefined, followup: SubagentFollowup | undefined): SubagentFollowup | undefined {
  const update = followup ?? checkpoint?.pendingFollowup;
  if (update) return { ...base, ...update };
  return checkpoint ? undefined : base;
}

class SubagentAttempt {
  private readonly profile: WorkerProfile;
  private tools: ToolDefinition[] = [];
  private allowedToolNames: ReadonlySet<string>;
  private candidates: readonly SubagentModelRoute[];
  private readonly messages: ChatMessage[];
  private readonly implement?: ImplementCallContext | undefined;
  private readonly hacker?: HackerCallContext | undefined;
  private readonly responder?: { readonly leaseId: string; readonly claimed: Set<string> } | undefined;
  private readonly repeats: RepeatGuard;
  private native = false;
  private contextLimit = 0;
  private outputLimit = RESERVED_OUTPUT_TOKENS;
  private compactionReserve = 0;
  private contextMargin = 0;
  private readonly meter: HistoryTokenMeter;
  private toolTokens = 0;
  private researchLimit = 0;
  private routeIndex = 0;
  private reportReason?: string | undefined;
  private readonly research?: ResearchEvidence | undefined;
  private modelOnlyRounds = 0;
  private compactionToolReplies = 0;
  private duplicateRounds = 0;
  private pending: SubagentCheckpoint["pending"];
  private pendingFollowup?: SubagentFollowup | undefined;
  private direction?: string | undefined;
  private readonly identity: Identity;
  private readonly sessionId: string;
  private readonly activity: WorkerActivity;
  private readonly executor: WorkerTools;
  private readonly engagement: ChildEngagement;
  private readonly subagentMcp?: SubagentMcp | undefined;
  private mcpContext?: ReturnType<SubagentMcp["turnContext"]> | undefined;
  private toolsRouteKey = "";
  private toolCalls = 0;
  private lastReminderCall = 0;
  private contextReminded = false;
  private compactMode?: boolean;
  private wrapUp?: { callsLeft: number; formatRetried: boolean } | undefined;
  private lastResponderMessage?: string | undefined;

  constructor(private readonly input: SubagentWorkerInput, private readonly root: string, private readonly signal: AbortSignal, private readonly slice: WorkerSlice) {
    const { run, checkpoint, modelChain, followup } = input;
    this.identity = input.identity ?? DEFAULT_IDENTITY;
    this.sessionId = subagentSessionId(run);
    this.activity = new WorkerActivity((event) => input.observe?.(event));
    this.profile = run.role ? HACKER_PROFILES[run.role] : PROFILES[run.mode ?? "research"];
    this.allowedToolNames = this.profile.toolNames;
    this.candidates = initialCandidates(run, modelChain);
    this.research = createResearch(run, checkpoint);
    this.messages = checkpoint ? this.restoreCheckpoint(checkpoint) : [];
    this.meter = new HistoryTokenMeter(this.messages);
    this.repeats = new RepeatGuard(checkpoint?.repeatedEvidence);
    this.pendingFollowup = initialFollowup(run.followup, checkpoint, followup);
    this.engagement = { sessionId: run.parentSessionId, engine: input.engagementPolicy ?? new EngagementPolicyEngine(), signal };
    const commands = sharedCommandsFor(input);
    if (this.profile.mode === "implement") {
      this.implement = {
        workspace: input.workspace!, scope: run.scope!, authorize: input.authorize, siblings: input.siblings, onMutation: input.recordMutation, engagement: this.engagement,
        checkClaims: input.claims?.check, grantClaims: input.claims?.grant, claimOwner: input.claims?.ownerOf, journal: input.journal, commands,
      };
    }
    if (run.role) this.hacker = this.hackerContext(run, checkpoint);
    this.subagentMcp = subagentMcpFor(input, this.hacker, commands);
    if (input.responderLeaseId) this.responder = { leaseId: input.responderLeaseId, claimed: new Set(checkpoint?.responderClaimed) };
    this.executor = this.buildWorkerTools();
  }

  private restoreCheckpoint(checkpoint: SubagentCheckpoint): ChatMessage[] {
    this.native = checkpoint.nativeTools ?? false;
    this.reportReason = checkpoint.reportReason;
    this.compactionToolReplies = checkpoint.compactionToolReplies ?? 0;
    this.pending = structuredClone(checkpoint.pending);
    this.direction = checkpoint.direction;
    const messages = structuredClone([...checkpoint.messages]);
    if (!this.input.run.cleanRoom) return messages;
    return messages.filter(message => message.role !== "system" || !message.content.startsWith(SUBAGENT_INDEX_PREFIX));
  }

  private buildWorkerTools(): WorkerTools {
    const { input, root, signal, slice, sessionId, implement, hacker, research, activity } = this;
    const session = new SessionTools(sessionId, this.identity, {
      signal, onPlan: plan => activity.plan(plan), allowedTools: this.profile.toolNames, sendToMain: input.sendToMain,
      askUser: input.askUser, acquirePrompt: input.acquirePrompt, authorize: input.authorize, responder: this.responderPorts(),
      onLoopReset: () => this.repeats.forget(),
    });
    return new WorkerTools({
      root, signal, slice, sessionId, implement, hacker, research, activity, session, mcp: this.subagentMcp, engagement: this.engagement,
      fileGuard: input.fileGuard,
      requestSecret: this.identity === "developer" && !hacker ? input.requestSecret : undefined,
      emit: event => input.emit(event), route: () => this.candidates[this.routeIndex]!,
    });
  }

  private hackerContext(run: SubagentWorkerInput["run"], checkpoint: SubagentCheckpoint | undefined): HackerCallContext {
    const role = run.role!;
    const targetDir = run.targetDir ?? this.root;
    const runDir = new OrchestrationStore(targetDir).ensureRunDir(run.id);
    const sharedDir = join(targetDir, "shared");
    const ownedSurfaceIds = run.targetScope?.surfaceIds ?? [];
    const parentFindingIds = run.parentFindingIds ?? [];
    return {
      role, targetDir, runDir, sharedDir, ownedSurfaceIds, parentFindingIds,
      requiredReferences: run.requiredReferences ?? resolveRequiredReferences(role, "bug_bounty", run.targetScope?.vulnFamilies ?? []),
      sessionId: run.parentSessionId,
      references: new HackerReferenceGate(checkpoint?.readReferences ?? []),
      scopeGuard: new HackerScopeGuard({
        role, targetDir, projectRoot: run.cwd, runDir, sharedDir, ownedSurfaceIds, parentFindingIds, sessionId: run.parentSessionId, engine: this.engagement.engine,
      }),
      authorize: this.input.authorize,
      onMutation: this.input.recordMutation,
    };
  }

  private responderPorts(): ChildResponderPorts | undefined {
    const responder = this.responder;
    if (!responder) return undefined;
    return {
      pendingNotifications: () => jobManager.getPendingNotifications(this.sessionId),
      isClaimed: (id) => responder.claimed.has(id),
      markRead: (id) => jobManager.markRead(id, this.sessionId),
      releaseClaim: (id) => { responder.claimed.delete(id); },
    };
  }

  async run(): Promise<string> {
    const { mcp } = this.input;
    if (mcp && mcp.getState().selection.mode !== "off") {
      await settleOperation(this.signal, () => mcp.ensureReady(), this.slice.signal);
    }
    const saved = this.input.run.chosenRoute ? undefined : this.input.checkpoint?.route;
    const initial = Math.max(0, this.candidates.findIndex((route) => saved && sameRoute(route, saved)));
    if (this.pending) this.resumePending();
    this.prepareRoute(this.candidates[initial]!, initial);
    this.restoreHistory();
    this.save();
    let firstRequest = true;
    const unsubscribeForeground = jobManager.subscribe((change) => {
      if (change.type === "foreground" && change.ownerSessionId === this.sessionId) {
        this.activity.foregroundShell(change.toolEventId, change.jobId);
      }
    });
    try {
      for (;;) {
        this.signal.throwIfAborted();
        this.slice.checkTime();
        this.applyRouteChange();
        this.applyBudget(this.candidates[this.routeIndex]!);
        await this.executePending();
        if (firstRequest) {
          restoreStandingBlocks(this.messages, this.input.projectInstructions, this.readWorkerIndex());
          firstRequest = false;
        }
        this.applyFollowup();
        this.applyMessages();
        this.refreshResponderInbox();
        this.maybeRemind();
        this.maybeWrapUp();
        const report = this.consume(await this.complete());
        if (report) return report;
      }
    } finally {
      unsubscribeForeground();
    }
  }

  private refreshResponderInbox(): void {
    const responder = this.responder;
    if (!responder) return;
    const running = jobManager.getRunningJobs(this.sessionId).filter((job) => job.responder);
    const delivery = jobManager.claimNextResponderNotification(this.sessionId, responder.leaseId);
    if (delivery) responder.claimed.add(delivery.id);
    const pending = jobManager.getPendingNotifications(this.sessionId)
      .filter((notification) => notification.responder && !notification.readAt && !notification.analyzedAt && !notification.archivedAt && responder.claimed.has(notification.id))
      .slice(0, 12);
    const message = childResponderContextMessage({ running, pending });
    if (!message || message === this.lastResponderMessage) return;
    this.lastResponderMessage = message;
    this.messages.push({ role: "user", content: message });
    this.save();
  }

  private maybeRemind(): void {
    if (!this.profile.role || this.reportReason) return;
    const overContext = this.estimate() >= this.researchLimit * 0.8;
    if (!overContext) this.contextReminded = false;
    const dueByCalls = this.toolCalls - this.lastReminderCall >= REMINDER_CALL_INTERVAL;
    const dueByContext = overContext && !this.contextReminded;
    if (!dueByCalls && !dueByContext) return;
    this.lastReminderCall = this.toolCalls;
    this.contextReminded = overContext;
    this.messages.push({ role: "user", content: HACKER_WORKER_REMINDER });
    this.save();
  }

  private maybeWrapUp(): void {
    if (!this.profile.role || this.wrapUp || this.reportReason) return;
    if (this.slice.remainingCalls > WRAP_UP_CALLS && this.slice.remainingMs > WRAP_UP_MS) return;
    const callsLeft = Math.min(WRAP_UP_CALLS, this.slice.remainingCalls);
    this.wrapUp = { callsLeft, formatRetried: false };
    this.slice.beginWrapUp();
    const tools = this.tools.filter(tool => WRAP_UP_TOOL_NAMES.has(tool.name)).map(tool => tool.name);
    const content = buildWrapUpPrompt(this.hacker?.runDir ?? this.root, this.input.run.attempt, tools, callsLeft);
    this.messages.push({ role: "user", content });
    this.input.emit({ kind: "notice", text: "Budget wrap-up: flushing shard and report." });
    this.save();
  }

  private resumePending(): void {
    this.activity.announce(this.pending!.calls, this.pending!.next);
    if (this.implement) return this.sealPending("Interrupted before confirmation. Inspect workspace state before reissuing any write.");
    if (this.input.followup) this.sealPending("Interrupted without a recorded result. Reissue only if the follow-up still needs it.");
  }

  private applyRouteChange(): void {
    const route = this.input.takeRoute?.();
    if (!route) return;
    this.candidates = preferRoute(route, this.input.modelChain);
    this.routeIndex = 0;
    this.input.emit({ kind: "notice", text: boundedOutput(`Model changed to ${route.provider}/${route.model}`) });
  }

  private applyNativeDialect(native: boolean): void {
    if (this.native !== native) {
      const adapted = adaptSubagentHistory(this.messages, this.native, native);
      this.messages.splice(0, this.messages.length, ...adapted);
    }
    this.messages[0] = { role: "system", content: this.systemPrompt(native) };
    this.meter.invalidate();
  }

  private prepareRoute(route: SubagentModelRoute, index: number): void {
    const { checkpoint, modelChain, run } = this.input;
    const saved = checkpoint?.route;
    const resumed = saved ? sameRoute(route, saved) : index === 0 && !modelChain?.length && !run.chosenRoute;
    const native = (resumed ? checkpoint?.nativeTools : undefined) ?? (resolveToolDialect(route.provider, route.model) !== "none");
    this.applyBudget(route);
    this.applyRouteTools(route);
    this.prepareSystem(native);
    this.routeIndex = index;
    this.input.noteRoute?.(route);
  }

  private prepareSystem(native: boolean): void {
    const { role } = this.profile;
    const compact = Boolean(role) && this.contextLimit <= COMPACT_CONTEXT_LIMIT;
    const system = this.messages[0];
    if (!system) {
      this.messages.push({ role: "system", content: this.systemPrompt(native) }, { role: "user", content: assignmentMessage(this.input, this.root) });
    } else {
      this.compactMode ??= role ? system.content.startsWith(HACKER_PROFILES[role].compactSystem) : false;
      const privateIndex = this.input.run.cleanRoom && system.content.includes(`\n\n${SUBAGENT_INDEX_PREFIX}\n`);
      if (privateIndex || this.native !== native || this.compactMode !== compact) this.applyNativeDialect(native);
    }
    this.native = native;
    this.compactMode = compact;
  }

  private refreshMcpContext(): void {
    const mcp = this.subagentMcp;
    if (!mcp || this.reportReason) return;
    const prompt = this.input.followup?.prompt ?? this.input.run.prompt;
    this.mcpContext ??= mcp.turnContext(this.native, prompt, this.contextLimit);
    this.mcpContext.refresh(this.messages);
  }

  private applyRouteTools(route: SubagentModelRoute): void {
    const key = `${this.profile.role ?? this.profile.mode}|${route.provider}|${route.model}`;
    if (key === this.toolsRouteKey) return;
    this.toolsRouteKey = key;
    this.mcpContext = undefined;
    const { role } = this.profile;
    const tools = this.routeTools(route);
    if (this.subagentMcp) tools.push(...this.subagentMcp.schemasForRoute(route.provider, route.model));
    const hacker = this.identity === "hacker" || role;
    const visible = (tool: ToolDefinition) => !PLAN_TOOL_NAMES.has(tool.name) && (role || !tool.name.startsWith("creds."));
    this.tools = hacker ? tools.filter(visible).map(hackerToolDescription) : tools;
    this.allowedToolNames = new Set(this.tools.map(tool => tool.name));
    this.toolTokens = estimateToolSchemaTokens(this.tools);
    if (!this.native) this.refreshFencedSchemas();
  }

  private routeTools({ provider, model }: SubagentModelRoute): ToolDefinition[] {
    const { role, tools } = this.profile;
    if (role) return hackerToolsForRoute(role, provider, model).tools.filter(tool => !MCP_AGENT_TOOL_NAMES.has(tool.name));
    const vision = modelSupportsVision(provider, model);
    return structuredClone(tools.filter(tool => vision || tool.name !== "image.view"));
  }

  private refreshFencedSchemas(): void {
    const system = this.messages[0];
    if (system?.role !== "system") return;
    const index = system.content.lastIndexOf(FENCED_SCHEMAS);
    if (index < 0) return;
    const content = system.content.slice(0, index) + FENCED_SCHEMAS + JSON.stringify(this.tools);
    if (content === system.content) return;
    this.messages[0] = { ...system, content };
    this.meter.invalidate();
  }

  private systemPrompt(native: boolean): string {
    const base = this.profile.role
      ? hackerSystemFor(this.profile.role, this.contextLimit)
      : profileSystem(this.profile, this.identity);
    const hiddenSkill = this.hiddenSupermanAppendix();
    const { projectInstructions } = this.input;
    const standingOrders = projectInstructions ? `\n\n${projectInstructions}` : "";
    return base + hiddenSkill + standingOrders + (native ? "" : FENCED_SCHEMAS + JSON.stringify(this.tools));
  }

  private readWorkerIndex(): string | undefined {
    const { run } = this.input;
    return run.cleanRoom ? undefined : loadSubagentIndexBlock([run.targetDir, run.cwd]);
  }

  private hiddenSupermanAppendix(): string {
    if (this.profile.role) {
      const { supermanDir, supermanFile } = this.input;
      if (!supermanDir || !supermanFile) return "";
      return [
        "",
        "",
        SUPERMAN_HIDDEN_START,
        `## Auto-attached skill: ${SUPERMAN_SKILL_NAME}`,
        `Directory: ${supermanDir} (core file: ${supermanFile}). The core body is preloaded above; do NOT call skill.load for this core. Use fs.read for matching references/*.md before testing any surface.`,
        SUPERMAN_HIDDEN_END,
      ].join("\n");
    }
    if (this.identity === "hacker" && this.input.supermanSkillBlock) {
      return `\n\n${this.input.supermanSkillBlock}`;
    }
    return "";
  }

  private applyBudget(route: SubagentModelRoute): void {
    this.contextLimit = subagentContextLimit(route.provider, route.model, this.input.contextLimitTokens?.());
    this.outputLimit = modelMaxOutputTokens(route.provider, route.model) ?? RESERVED_OUTPUT_TOKENS;
    this.compactionReserve = Math.min(4096, this.outputLimit, Math.floor(this.contextLimit / 8));
    this.contextMargin = Math.min(2048, Math.floor(this.contextLimit / 16));
    this.researchLimit = this.contextLimit - 2 * this.compactionReserve - this.contextMargin * 2;
  }

  private estimate(): number {
    return this.meter.estimate() + (this.native ? this.toolTokens : 0);
  }

  private restoreHistory(): void {
    const { checkpoint, run } = this.input;
    if (checkpoint?.finished) {
      this.repeats.forget();
      this.reportReason = undefined;
      this.pending = undefined;
      if (!this.pendingFollowup) this.messages.push({ role: "user", content: "The parent explicitly restarted this assignment. Reuse gathered evidence, address only material remaining gaps, and report." });
    } else if (!checkpoint && run.attempt > 1 && (run.events.length || run.lastKnownSummary || run.compaction)) {
      const followup = this.pendingFollowup ? estimateMessagesTokens([followupMessage(this.pendingFollowup)]) : 0;
      const reserve = this.compactionReserve + this.contextMargin + followup;
      const chars = Math.max(0, Math.floor((this.researchLimit - this.estimate() - reserve) * 3.3));
      const content = run.compaction?.attempt === run.attempt - 1 && !run.compaction.duringTurn
        ? checkpointBody(run.compaction.summary).slice(0, chars) : historyContext(run, chars);
      if (content) this.messages.push({ role: "user", content });
    }
  }

  private applyFollowup(): void {
    if (!this.pendingFollowup) return;
    this.messages.push(followupMessage(this.pendingFollowup));
    this.direction = undefined;
    this.pendingFollowup = undefined;
    this.reportReason = undefined;
    this.modelOnlyRounds = 0;
    this.repeats.forget();
    this.duplicateRounds = 0;
    this.save();
  }

  private save(finished = false): void {
    this.input.saveCheckpoint?.({
      messages: this.messages.slice(), nativeTools: this.native, route: this.candidates[this.routeIndex], reportReason: this.reportReason, pending: this.pending,
      ...(this.compactionToolReplies ? { compactionToolReplies: this.compactionToolReplies } : {}),
      pendingFollowup: this.pendingFollowup, finished, identity: this.identity, direction: this.direction,
      repeatedEvidence: this.repeats.checkpoint(), research: this.research?.checkpoint(),
      ...(this.hacker ? { readReferences: this.hacker.references.snapshot() } : {}),
      ...(this.responder ? { responderClaimed: [...this.responder.claimed] } : {}),
    });
    this.input.noteContextTokens?.(this.estimate());
  }

  private applyMessages(): boolean {
    const messages = this.input.takeMessages?.() ?? [];
    if (!messages.length) return false;
    this.sealPending("Superseded by a new message. Not executed.");
    for (const message of messages) {
      this.input.emit({ kind: "notice", text: directionNotice(message) });
      this.activity.prompt(promptBlockText(message.text, message.context));
    }
    this.direction = directionText(messages);
    this.messages.push({ role: "user", content: this.direction });
    this.modelOnlyRounds = 0;
    this.save();
    return true;
  }

  private get overBudget(): boolean {
    return Boolean(this.reportReason) || this.estimate() >= this.researchLimit;
  }

  private async executePending(): Promise<void> {
    if (!this.pending) return;
    let progressed = false;
    if (!this.overBudget) this.executor.prefetch(this.pending.calls, this.pending.next);
    while (this.pending.next < this.pending.calls.length) {
      if (this.applyMessages()) return;
      if (this.overBudget) {
        this.trimPending();
        this.duplicateRounds = 0;
        this.save();
        return;
      }
      const advanced = await this.settleTool(this.pending.calls[this.pending.next]!);
      progressed ||= advanced;
    }
    this.pending = undefined;
    this.save();
    if (progressed) this.duplicateRounds = 0;
    else if (!this.research) this.repair();
    else if (++this.duplicateRounds >= MODEL_ONLY_REPAIR_LIMIT) throw new PauseWorker("duplicate_reads");
  }

  private async settleTool(call: ToolCall): Promise<boolean> {
    this.signal.throwIfAborted();
    const index = this.pending!.next;
    const { result, ran } = await this.executor.run(call, index);
    const visible = publicToolResult(result);
    this.activity.settleTool(index, call, visible);
    this.toolCalls += 1;
    const repeats = this.research ? 0 : this.repeats.record(call, visible);
    const progressed = this.research ? result.ok && !result.suppressedRepeat : ran && repeats === 1;
    this.appendResult(call, result, progressed);
    this.slice.checkAfterTool(progressed);
    if (repeats >= 8) throw new Error(`${this.profile.role ?? "Implementation subagent"} repeated the same tool with unchanged output eight times.`);
    return progressed;
  }

  private appendResult(call: ToolCall, result: ToolResult, novel: boolean): void {
    const pending = this.pending!;
    const allowance = Math.max(256, Math.floor((this.researchLimit - this.estimate()) * 3.3) - 1024);
    const formatted = this.profile.role ? formatHackerOutput(call.name, result, allowance) : formatWorkerOutput(call.name, result, allowance);
    const content = nativeSearchContent(call, result, pending.native, allowance) ?? formatted.output;
    const output = result.sensitive ? publicToolResult(result).output : formatted.output;
    this.input.emit({ kind: "tool", text: output });
    if (this.research || novel) this.modelOnlyRounds = 0;
    const message = resultMessage(pending.native, call, content, formatted.ok);
    if (result.sensitive) {
      const placeholder = resultMessage(pending.native, call, output, formatted.ok);
      this.meter.attachPrivateResult(placeholder, message, this.candidates[this.routeIndex]!);
      this.insertToolResults([placeholder]);
    } else this.insertToolResults([message]);
    const images = toolImageMessage(call, result);
    if (images) this.messages.push(images);
    this.pending = { ...pending, next: pending.next + 1 };
    this.save();
  }

  private insertToolResults(results: ChatMessage[]): void {
    let end = this.messages.length;
    if (results[0]?.role === "tool") {
      while (end > 0 && this.messages[end - 1]!.role === "user") end--;
    }
    if (end === this.messages.length) {
      this.messages.push(...results);
      return;
    }
    this.messages.splice(end, 0, ...results);
    this.meter.invalidate();
  }

  private trimPending(): void {
    const pending = this.pending;
    if (!pending || pending.next === pending.calls.length) return;
    this.activity.skip(pending.calls, pending.next, "Skipped to compact the context first.");
    this.pending = undefined;
    this.meter.invalidate();
    let index = this.messages.length - pending.next - 1;
    while (index >= 0 && this.messages[index]!.role !== "assistant") index--;
    if (index < 0) throw new Error("Missing assistant message for the pending tool batch");
    const assistant = this.messages[index]!;
    const settled = pending.calls.slice(0, pending.next);
    if (pending.native) {
      this.messages[index] = { role: "assistant", content: assistant.content, toolCalls: assistant.toolCalls?.slice(0, pending.next) };
      return;
    }
    const prose = assistant.content.replace(/```tool\s*[\s\S]*?```/gi, "").trim();
    const fences = settled.map((call) => `\`\`\`tool\n${JSON.stringify(call)}\n\`\`\``);
    this.messages[index] = { role: "assistant", content: [prose, ...fences].filter(Boolean).join("\n") };
  }

  private repair(reason = "no new evidence"): undefined {
    this.duplicateRounds = 0;
    this.modelOnlyRounds++;
    this.save();
    if (this.research || this.profile.role) {
      if (this.modelOnlyRounds >= MODEL_ONLY_REPAIR_LIMIT) throw new PauseWorker("invalid_replies");
    } else if (this.modelOnlyRounds >= 3) {
      throw new Error(`Implementation subagent stopped after three unsuccessful rounds. Last issue: ${reason}.`);
    }
    return undefined;
  }

  private compact(): void {
    if (this.reportReason) return this.activity.startCompaction(this.estimate());
    const requested = this.messages.length > 2 && this.input.takeCompaction?.() === true;
    if (!requested && this.estimate() + this.compactionReserve < this.researchLimit) return;
    this.reportReason = requested ? "requested by the user" : "model context window requires compaction";
    const available = this.contextLimit - this.contextMargin - this.estimate() - this.compactionReserve;
    this.messages.push(workerCompactionPrompt(this.messages, this.identity, this.reportReason, available));
    this.input.emit({ kind: "notice", text: `Compacting evidence to continue: ${this.reportReason}` });
    this.activity.startCompaction(this.estimate());
    this.save();
  }

  private async complete(): Promise<CompletionResult> {
    const result = await runSubagentModelRotation({
      candidates: this.candidates, signal: this.signal, startIndex: this.routeIndex, attemptsPerCandidate: this.input.modelChain?.length ? 2 : 1,
      onSwitch: (error, route) => {
        const reason = error instanceof Error ? error.message : String(error);
        this.input.emit({ kind: "notice", text: boundedOutput(`switching subagent model → ${route.provider}/${route.model} (${reason})`) });
      },
      stream: (route, attempt, lastResort) => {
        this.prepareRoute(route, this.candidates.indexOf(route));
        this.refreshMcpContext();
        this.compact();
        this.slice.checkTime();
        return streamSubagentReply(this.request(route), this.input, this.messages, Boolean(this.reportReason), {
          deadline: this.slice.signal, activity: this.activity.openReply(this.native), onHistoryChange: () => this.meter.invalidate(), onOutput: this.slice.progress,
          waitOutTransientErrors: lastResort && attempt === 0,
        });
      },
    });
    this.slice.checkTime();
    this.slice.progress();
    return result.value;
  }

  private routeThinking({ provider, model }: SubagentModelRoute) {
    const main = this.input.mainThinking?.();
    return resolveSubagentThinking({
      provider, model, mainProvider: main?.provider, mainModel: main?.model,
      mainThinking: main?.thinking, chosenThinking: this.input.chosenThinking?.(),
    });
  }

  private request(route: SubagentModelRoute): CompletionRequest & { signal: AbortSignal } {
    const reporting = Boolean(this.reportReason);
    const bareCompaction = reporting && this.compactionToolReplies >= COMPACTION_TOOL_REPLY_LIMIT;
    const messages = this.meter.forRoute(route);
    const inputTokens = this.estimate();
    const responseLimit = reporting ? this.contextLimit - this.contextMargin : this.researchLimit;
    const maxTokens = Math.min(this.outputLimit, responseLimit - inputTokens);
    if (maxTokens <= 0) throw new Error(CONTEXT_BUDGET_EXHAUSTED);
    return {
      provider: route.provider, model: route.model, messages, maxTokens, signal: this.signal,
      thinking: this.routeThinking(route), purpose: this.profile.purpose,
      allowModelFallback: false, preferModelFallback: false,
      ...(this.native && !bareCompaction ? { tools: this.tools, toolChoice: "auto" as const, parallelToolCalls: true } : {}),
    };
  }

  private parseTextCalls(text: string): { readonly calls: ToolCall[] } | { readonly problem: string } {
    const allowed = this.wrapUp ? WRAP_UP_TOOL_NAMES : this.allowedToolNames;
    const parsed = safeFencedCalls(text, allowed, this.wrapUp ? undefined : this.subagentMcp);
    if ("problem" in parsed && !this.profile.role) throw new Error(parsed.problem);
    return parsed;
  }

  private consumeWrapUpBudget(calls: ToolCall[]): string | undefined {
    if (!this.wrapUp || !calls.length) return undefined;
    if (this.wrapUp.callsLeft <= 0) return "Wrap-up tool budget is exhausted. Return the required report now without tools.";
    const denied = calls.find(call => !WRAP_UP_TOOL_NAMES.has(call.name) || !this.allowedToolNames.has(call.name));
    if (denied) return `Tool denied: ${denied.name}. Use only the provided wrap-up tools or return the required report.`;
    if (calls.length > this.wrapUp.callsLeft) return `Only ${this.wrapUp.callsLeft} wrap-up tool call(s) remain. Batch fewer calls or return the required report now.`;
    this.wrapUp.callsLeft -= calls.length;
    return undefined;
  }

  private consume(reply: CompletionResult): string | undefined {
    if (reply.text.includes(SUPERMAN_HIDDEN_START)) reply = { ...reply, text: stripHiddenSupermanSection(reply.text) };
    const status = subagentReportStatus(reply.text, this.profile.mode, this.profile.role);
    if (this.reportReason) return this.retainMemory(reply, status);
    this.publish(reply);
    if (reply.finishReason === "length") return this.retryTruncated(reply.text);
    const native = nativeCalls(reply);
    const parsed: { readonly calls: ToolCall[] } | { readonly problem: string } = native ? { calls: native } : this.parseTextCalls(reply.text);
    if ("problem" in parsed) {
      this.messages.push({ role: "user", content: `${parsed.problem}. Use only your provided tool names and exact name/args envelopes, or return the required report now.` });
      return this.repair("denied or malformed tool call");
    }
    const { calls } = parsed;
    const wrapUpProblem = this.consumeWrapUpBudget(calls);
    if (wrapUpProblem) return this.refuseCalls(reply, native, wrapUpProblem, "wrap-up call budget exceeded");
    return this.finishOrQueueReply(reply, calls, native, status);
  }

  private refuseCalls(reply: CompletionResult, native: NativeToolCall[] | undefined, content: string, reason: string): undefined {
    if (native) this.messages.push(assistantMessage(reply, native), ...native.map(call => resultMessage(true, call, content, false)));
    else this.messages.push({ role: "user", content });
    return this.repair(reason);
  }

  private finishOrQueueReply(reply: CompletionResult, calls: ToolCall[], native: NativeToolCall[] | undefined, status: "completed" | "partial" | undefined): string | undefined {
    if (reply.text.trim() || calls.length) this.messages.push(assistantMessage(reply, native));
    if (calls.length) {
      this.pending = { calls, native: Boolean(native), next: 0 };
      this.activity.announce(calls);
      this.save();
      return undefined;
    }
    if (reply.finishReason !== "tool_calls" && status) {
      this.save(true);
      return reply.text;
    }
    return this.rejectReport(reply.text);
  }

  private retryTruncated(text: string): undefined {
    if (text.trim()) this.messages.push({ role: "assistant", content: text });
    this.messages.push({ role: "user", content: "The response was truncated. Use shorter tool arguments or report from retained evidence." });
    return this.repair();
  }

  private rejectReport(text: string): undefined {
    if (this.wrapUp && this.wrapUp.callsLeft <= 0) {
      if (this.wrapUp.formatRetried) {
        this.sealPending();
        throw new PauseWorker("tool_calls");
      }
      this.wrapUp.formatRetried = true;
    }
    const problem = subagentReportProblem(text, this.profile.mode, this.profile.role) ?? this.profile.invalid;
    this.messages.push({ role: "user", content: `The response is not a valid report. ${problem} Reformat retained evidence; do not re-search to fix formatting.` });
    return this.repair("invalid report format or missing required evidence");
  }

  private publish(reply: CompletionResult): void {
    this.activity.reply(reply);
    if (!reply.text) {
      this.input.emit({ kind: "assistant", text: "", live: "drop" });
      return;
    }
    const hidden = /^Status: partial\b/i.test(reply.text.trimStart()) || reply.finishReason === "length";
    this.input.emit({ kind: hidden ? "notice" : "assistant", text: reply.text, live: "commit" });
  }

  private retainMemory(reply: CompletionResult, status: "completed" | "partial" | undefined): undefined {
    const calls = nativeCalls(reply);
    if (calls) {
      this.compactionToolReplies++;
      return this.refuseCalls(reply, calls, COMPACTION_TOOL_RESULT, "tool call during compaction");
    }
    this.compactionToolReplies = 0;
    const limit = Math.min(this.outputLimit, this.contextLimit - this.contextMargin - this.estimate());
    const invalid = reply.finishReason === "tool_calls" || isCompactionCompletionTruncated(reply, limit);
    const summary = invalid ? undefined : workerMemory(reply.text, Boolean(status));
    if (!summary) {
      this.messages.push({ role: "user", internal: true, content: "Return only concise, complete continuation memory with ## Active goal and ## Current state and next steps. No tools or transcript replay." });
      return this.repair("invalid compaction memory");
    }
    const next = workerContinuation({
      messages: this.messages, summary, identity: this.identity, native: this.native,
      budgetTokens: this.researchLimit - this.compactionReserve - (this.native ? this.toolTokens : 0),
      followup: this.input.run.followup, direction: this.direction,
      projectInstructions: this.input.projectInstructions,
      subagentIndex: this.readWorkerIndex(),
    });
    this.messages.splice(0, this.messages.length, ...next);
    this.meter.invalidate();
    this.repeats.forget();
    this.research?.compacted();
    this.mcpContext = undefined;
    this.lastResponderMessage = undefined;
    if (this.estimate() + this.compactionReserve >= this.researchLimit) {
      this.messages.push(workerCompactionPrompt(this.messages, this.identity, "the checkpoint is too large", 0));
      return this.repair("compaction memory is too large");
    }
    this.messages.push({ role: "user", internal: true, content: `${this.profile.checkpoint}\nContinue the assignment from this memory. Resolve only material in-scope gaps, then report. Do not repeat completed work.` });
    this.modelOnlyRounds = 0;
    this.reportReason = undefined;
    this.activity.finishCompaction(summary, this.estimate());
    this.input.emit({ kind: "notice", text: "Evidence checkpoint retained; continuing the assignment." });
    this.save();
    return;
  }

  sealPending(content = "Paused without a result. Reissue only if the parent still needs it."): void {
    const pending = this.pending;
    if (!pending) return this.save();
    this.activity.skip(pending.calls, pending.next, content);
    this.insertToolResults(pending.calls.slice(pending.next).map(call => resultMessage(pending.native, call, content, false)));
    this.pending = undefined;
    this.save();
  }

  close(reason: string): void {
    this.activity.close(reason);
  }
}

async function resolveRoot(input: SubagentWorkerInput): Promise<string> {
  const { run } = input;
  const assigned = input.workspace?.cwd ?? run.targetDir ?? run.cwd;
  const path = await realpath(assigned).catch(() => undefined);
  if (!path || !(await stat(path)).isDirectory()) {
    throw new Error(run.targetDir ? `Assigned targetDir is not a directory: ${run.targetDir}` : "Assigned cwd is not a directory");
  }
  return path;
}

async function buildAttemptWorkerInput(input: SubagentWorkerInput, leaseId: string | undefined): Promise<SubagentWorkerInput> {
  const scopeContext = input.run.role ? scopeContextMessage(await loadScopeForSession(input.run.parentSessionId)) : undefined;
  const { block: projectInstructions } = await loadAgentInstructions({ cwd: input.run.cwd });
  const hacker = Boolean(input.run.role) || input.identity === "hacker";
  const meta = hacker ? supermanSkillMeta() : undefined;
  const supermanSkillBlock = hacker && !input.run.role ? await loadSupermanSkillContextBlock() : undefined;
  return {
    ...input,
    projectInstructions,
    ...(leaseId ? { responderLeaseId: leaseId } : {}),
    ...(scopeContext ? { scopeContext } : {}),
    ...(meta ? { supermanDir: meta.dir, supermanFile: meta.file } : {}),
    ...(supermanSkillBlock ? { supermanSkillBlock } : {}),
  };
}

async function runAttempt(input: SubagentWorkerInput): ReturnType<SubagentWorker> {
  const { run } = input;
  const implementing = run.mode === "implement";
  if (implementing && (!input.workspace || !run.scope?.length)) throw new Error("Implementation subagents require a prepared workspace and an owned scope");
  const slice = new WorkerSlice(run, input.pause);
  const signal = AbortSignal.any([input.signal, slice.signal]);
  let attempt: SubagentAttempt | undefined;
  const childSessionId = subagentSessionId(run);
  const leaseId = jobManager.activateResponderLease(childSessionId);
  try {
    if (run.role || input.identity === "hacker") await settleOperation(signal, () => ensureSupermanSkillMaterialized(), slice.signal);
    const root = await settleOperation(signal, () => resolveRoot(input), slice.signal);
    attempt = new SubagentAttempt(await buildAttemptWorkerInput(input, leaseId), root, signal, slice);
    return await attempt.run();
  } catch (error) {
    attempt?.close(error instanceof Error ? error.message : String(error));
    input.signal.throwIfAborted();
    if (!(error instanceof PauseWorker)) throw error;
    attempt?.sealPending();
    return slice.pause(error.reason);
  } finally {
    if (leaseId) jobManager.releaseResponderLease(childSessionId, leaseId);
    slice.close();
  }
}

export const runSubagent: SubagentWorker = async (input) => {
  try {
    return await withSessionAffinity(subagentSessionId(input.run), () => runAttempt(input), input.identity);
  } catch (error) {
    input.emit({ kind: "notice", text: boundedOutput(`Subagent did not complete: ${error instanceof Error ? error.message : String(error)}`) });
    throw error;
  }
};
