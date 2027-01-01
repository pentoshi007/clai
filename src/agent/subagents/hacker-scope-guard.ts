import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import {
  actionFromUrl,
  EngagementPolicyEngine,
  engagementActionsForToolCall,
  evaluateEngagementAction,
} from "../../safety/engagement-policy.js";
import { loadScopeForSession, scopeHasRules, scopeTargetStatus, type EngagementScope } from "../../store/scope.js";
import { commandContainsNetworkScanner } from "../../safety/classifier.js";
import { outOfScopeToolMessage } from "../scope-context.js";
import { isCanonicalToolName } from "../../mcp/names.js";
import { foldPathCase } from "../../os/case-folding.js";
import { isMcpInvocation } from "../../tools/definitions.js";
import type { ToolCall, ToolResult } from "../../types.js";
import { assertFetchTargetAllowed, clearEngagementActions } from "./child-engagement.js";
import { CreatedFiles } from "./hacker-created-files.js";
import { shellWriteAttempts, TerminalCwds, type WriteAttempt } from "./hacker-shell-writes.js";
import { findingNumber, ownsSurfaceFileName, type HackerSubagentRole } from "./hacker-types.js";
import { checkWorkspaceTarget, mutationPaths, SHELL_TOOLS } from "./write-boundary.js";

const MUTATIONS: ReadonlySet<string> = new Set(["fs.write", "fs.writeMany", "fs.edit", "fs.replaceLines", "fs.append", "fs.delete"]);
const REMOTE_COMMAND = /\b(?:curl|wget|httpie|nmap|masscan|nikto|nuclei|ffuf|gobuster|sqlmap|hydra|metasploit|msfconsole|dig|nslookup|host|ping|traceroute|tracepath|nc|netcat|telnet|ssh|ftp|openssl\s+s_client)\b/i;
const URL_TEST = /https?:\/\/[^\s"'<>]+/i;
const noop = (): void => undefined;

const normPath = (value: string): string => {
  const plain = value.startsWith("\\\\?\\UNC\\") ? `\\\\${value.slice(8)}` : value.startsWith("\\\\?\\") ? value.slice(4) : value;
  return foldPathCase(plain);
};

export interface HackerScopeGuardOptions {
  readonly role: HackerSubagentRole;
  readonly targetDir: string;
  readonly projectRoot?: string | undefined;
  readonly runDir: string;
  readonly sharedDir: string;
  readonly ownedSurfaceIds: readonly string[];
  readonly parentFindingIds?: readonly string[] | undefined;
  readonly sessionId: string;
  readonly windowsShell?: boolean | undefined;
  readonly loadScope?: (() => Promise<EngagementScope | undefined>) | undefined;
  readonly engine?: EngagementPolicyEngine | undefined;
}

function within(parent: string, child: string): boolean {
  const left = normPath(parent);
  const right = normPath(child);
  return right === left || right.startsWith(left.endsWith(sep) ? left : `${left}${sep}`);
}

function samePath(left: string, right: string): boolean {
  return normPath(left) === normPath(right);
}

function resolveReal(path: string, hops = 0): string {
  const absolute = resolve(path);
  const missing: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      const real = realpathSync(current);
      return missing.length ? join(real, ...missing.reverse()) : real;
    } catch {
      if (hops < 16) {
        try {
          if (lstatSync(current).isSymbolicLink()) {
            const linked = resolve(dirname(current), readlinkSync(current));
            const next = missing.length ? join(linked, ...missing.reverse()) : linked;
            return resolveReal(next, hops + 1);
          }
        } catch {
        }
      }
      const parent = dirname(current);
      if (parent === current) return absolute;
      missing.push(basename(current));
      current = parent;
    }
  }
}

function collectUrls(value: unknown, found: string[]): void {
  if (typeof value === "string") {
    for (const match of value.matchAll(/https?:\/\/[^\s"'<>]+/gi)) found.push(match[0]);
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) collectUrls(entry, found);
    return;
  }
  if (value && typeof value === "object") {
    for (const entry of Object.values(value)) collectUrls(entry, found);
  }
}

export function isOutboundTargetCall(call: ToolCall): boolean {
  if (call.name === "web.fetch" || call.name === "mcp.call") return true;
  if (!SHELL_TOOLS.has(call.name)) return false;
  if (call.name === "terminal.send") {
    const text = typeof call.args?.text === "string" ? call.args.text : "";
    return URL_TEST.test(text) || REMOTE_COMMAND.test(text);
  }
  return engagementActionsForToolCall(call).length > 0;
}

function hostKnown(target: string, scope: EngagementScope | undefined, knownHosts: ReadonlySet<string>): boolean {
  if (knownHosts.has(normPath(target))) return true;
  return Boolean(scope && scopeHasRules(scope) && scopeTargetStatus(target, scope) === "authorized");
}

function urlHostKnown(url: string, scope: EngagementScope | undefined, knownHosts: ReadonlySet<string>): boolean {
  try {
    return hostKnown(actionFromUrl({ url, method: "GET", phase: "enumeration", capability: "passive" }).target, scope, knownHosts);
  } catch {
    return false;
  }
}

const CANONICAL_FINDING_FILE = /^f-\d+(?:-|\.|$)/i;
const CONTAINER_DIRS: ReadonlySet<string> = new Set(["surfaces", "evidence", "findings", "shared"]);
const WORKING_ROLES: ReadonlySet<HackerSubagentRole> = new Set(["hacker_recon", "hacker_tester", "hacker_validator"]);

function isDraftEvidencePath(parts: readonly string[]): boolean {
  if (parts[0]?.toLowerCase() !== "evidence") return false;
  if (parts.length === 2 && parts[1]?.toLowerCase() === "index.jsonl") return false;
  return true;
}

function isDraftFindingsPath(parts: readonly string[]): boolean {
  if (parts[0]?.toLowerCase() !== "findings") return false;
  if (parts.length < 2) return false;
  return !CANONICAL_FINDING_FILE.test(parts[1] ?? "");
}

function isAllowedContainerMkdir(parts: readonly string[]): boolean {
  const head = parts[0]?.toLowerCase() ?? "";
  if (!CONTAINER_DIRS.has(head)) return false;
  if (head === "surfaces") return parts.length === 1;
  if (head === "evidence") return isDraftEvidencePath(parts);
  if (head === "findings") return parts.length === 1 || isDraftFindingsPath(parts);
  return true;
}

export function isMainAgentTargetCall(call: ToolCall, scope: EngagementScope | undefined, knownTargetHosts: readonly string[]): boolean {
  const known = new Set(knownTargetHosts.map((host) => normPath(host)));
  if (call.name === "web.fetch") {
    const url = typeof call.args.url === "string" ? call.args.url : "";
    return Boolean(url && urlHostKnown(url, scope, known));
  }
  if (isMcpInvocation(call.name)) {
    const urls: string[] = [];
    collectUrls(call.args, urls);
    return urls.some((url) => urlHostKnown(url, scope, known));
  }
  if (!SHELL_TOOLS.has(call.name)) return false;
  const text = call.name === "terminal.send" ? call.args.text : call.args.command;
  if (typeof text === "string" && commandContainsNetworkScanner(text)) return true;
  return engagementActionsForToolCall(call).some((action) => hostKnown(action.target, scope, known));
}

export class HackerScopeGuard {
  private readonly engine: EngagementPolicyEngine;
  private readonly windowsShell: boolean;
  private readonly created: CreatedFiles;
  private readonly terminals: TerminalCwds;
  private readonly pendingCreated = new WeakMap<ToolCall, string[]>();

  constructor(private readonly options: HackerScopeGuardOptions) {
    this.engine = options.engine ?? new EngagementPolicyEngine();
    this.windowsShell = options.windowsShell ?? process.platform === "win32";
    this.created = new CreatedFiles(options.runDir);
    this.terminals = new TerminalCwds(options.runDir, this.windowsShell);
  }

  async authorize(call: ToolCall, signal?: AbortSignal, onWait?: (note: string) => void): Promise<() => void> {
    if (MUTATIONS.has(call.name)) {
      for (const path of mutationPaths(call)) {
        await this.checkTarget(call, { absolute: resolve(this.options.targetDir, path), typed: path, mkdir: false });
      }
      return noop;
    }
    if (call.name === "web.fetch") {
      await this.checkWebFetch(call);
      return noop;
    }
    if (call.name === "mcp.call" || isCanonicalToolName(call.name)) {
      await this.checkMcpArguments(call.args ?? {});
      return noop;
    }
    if (SHELL_TOOLS.has(call.name)) return this.checkShell(call, signal, onWait);
    return noop;
  }

  recordCompleted(call: ToolCall, result: ToolResult): void {
    const created = this.pendingCreated.get(call);
    this.pendingCreated.delete(call);
    if (created && (result.ok || SHELL_TOOLS.has(call.name))) this.created.add(created);
    this.terminals.record(call, result);
  }

  private scope(): Promise<EngagementScope | undefined> {
    return this.options.loadScope ? this.options.loadScope() : loadScopeForSession(this.options.sessionId);
  }

  private async checkShell(call: ToolCall, signal: AbortSignal | undefined, onWait: ((note: string) => void) | undefined): Promise<() => void> {
    await this.checkShellWrites(call);
    const actions = engagementActionsForToolCall(call);
    if (this.options.role === "hacker_reviewer" && actions.length) {
      throw new Error("hacker_reviewer is offline: outbound target network is blocked. Analyze retained evidence only.");
    }
    if (!actions.length) return noop;
    const { release, note } = await clearEngagementActions({ engine: this.engine, scope: await this.scope(), signal }, call, actions);
    if (note) onWait?.(note);
    return release;
  }

  private async checkShellWrites(call: ToolCall): Promise<void> {
    for (const attempt of shellWriteAttempts(call, this.options, this.terminals, this.windowsShell)) {
      await this.checkTarget(call, attempt);
    }
  }

  private async checkWebFetch(call: ToolCall): Promise<void> {
    const url = typeof call.args.url === "string" ? call.args.url : "";
    if (!url) return;
    const method = typeof call.args.method === "string" && call.args.method.trim() ? call.args.method.trim() : "GET";
    const action = actionFromUrl({ url, method, phase: "enumeration", capability: "passive" });
    const scope = await this.scope();
    assertFetchTargetAllowed(scope, action.target);
    if (this.options.role === "hacker_reviewer" && scope && scopeHasRules(scope) && scopeTargetStatus(action.target, scope) === "authorized") {
      throw new Error("hacker_reviewer is offline: fetching in-scope targets is blocked. Use public advisories and documentation only.");
    }
  }

  async checkMcpArguments(args: Record<string, unknown>): Promise<void> {
    const urls: string[] = [];
    collectUrls(args, urls);
    if (!urls.length) return;
    const scope = await this.scope();
    if (this.offlineMcpRole()) {
      for (const url of urls) this.checkOfflineMcpUrl(scope, url);
      return;
    }
    for (const url of urls) {
      const action = actionFromUrl({ url, method: "GET", phase: "enumeration", capability: "passive" });
      const decision = evaluateEngagementAction(scope, action);
      if (!decision.allowed) {
        throw new Error(outOfScopeToolMessage({ target: action.target, reason: decision.reason, allowed: scope?.authorizedTargets }));
      }
    }
  }

  private offlineMcpRole(): boolean {
    return this.options.role === "hacker_reviewer" || this.options.role === "hacker_reporter";
  }

  private checkOfflineMcpUrl(scope: EngagementScope | undefined, url: string): void {
    const action = actionFromUrl({ url, method: "GET", phase: "enumeration", capability: "passive" });
    assertFetchTargetAllowed(scope, action.target);
    if (this.options.role === "hacker_reviewer" && scope && scopeHasRules(scope) && scopeTargetStatus(action.target, scope) === "authorized") {
      throw new Error("hacker_reviewer is offline: contacting in-scope targets via MCP is blocked. Use retained evidence and public documentation only.");
    }
  }

  private checkProjectBoundary(path: string, target: string, realRoot: string): void {
    const { projectRoot } = this.options;
    if (!projectRoot) return;
    const project = resolveReal(projectRoot);
    const projectInsideTarget = !samePath(project, realRoot) && within(realRoot, project);
    if (within(realRoot, target) && !projectInsideTarget) return;
    if (within(resolve(projectRoot), resolve(path)) || within(project, target)) {
      throw new Error(`Write denied: ${path} is inside the main project folder ${projectRoot}.`);
    }
  }

  private async checkTarget(call: ToolCall, attempt: WriteAttempt): Promise<void> {
    const path = attempt.absolute;
    const target = resolveReal(path);
    const realRoot = resolveReal(this.options.targetDir);
    this.checkProjectBoundary(path, target, realRoot);
    if (!within(resolve(this.options.targetDir), resolve(path)) && !within(realRoot, target)) return;
    await checkWorkspaceTarget(this.options.targetDir, path);
    if (!this.allowedWrite(target, attempt.mkdir)) throw new Error(this.writeDeniedMessage(attempt, target, realRoot));
    const run = resolveReal(this.options.runDir);
    if (within(run, target)) {
      if (this.reservedRunPath(relative(run, target), attempt.mkdir)) {
        throw new Error(`Write denied: ${path} is run metadata kept by the orchestrator. Use another file name under ${run}.`);
      }
      return;
    }
    this.checkSharedWork(call, attempt, target, run);
  }

  private checkSharedWork(call: ToolCall, attempt: WriteAttempt, target: string, run: string): void {
    if (attempt.mkdir || this.options.role === "hacker_reporter" || this.ownsSurfaceFile(target)) return;
    const key = normPath(target);
    if (!existsSync(attempt.absolute)) {
      this.pendingCreated.set(call, [...(this.pendingCreated.get(call) ?? []), key]);
      return;
    }
    if (this.created.has(key)) return;
    throw new Error(`Write denied: ${attempt.absolute} is existing shared work. Save a new copy under ${run}.`);
  }

  private reservedRunPath(local: string, mkdir: boolean): boolean {
    if (!local) return !mkdir;
    return /^(?:meta\.json|events\.jsonl|checkpoint-a\d+\.json|report-a\d+\.md|created\.json)$/i.test(local);
  }

  private writeDeniedMessage(attempt: WriteAttempt, realTarget: string, realRoot: string): string {
    const { absolute, typed, movedTo } = attempt;
    const subject = typed === absolute ? `${absolute} is` : `${typed} resolves to ${absolute},`;
    const movedIntoTarget = movedTo !== undefined && within(resolve(this.options.targetDir), resolve(movedTo));
    const moved = movedIntoTarget ? ` (the command's cd moved the working directory to ${movedTo})` : "";
    return `Write denied: ${subject} outside your shard${moved}. Write it to ${this.shardAlternative(realTarget, realRoot)}.`;
  }

  private shardAlternative(realTarget: string, realRoot: string): string {
    const { role, runDir, parentFindingIds } = this.options;
    const name = basename(realTarget);
    if (role === "hacker_reviewer") return join(runDir, name);
    if (role === "hacker_reporter") {
      const shards = (parentFindingIds ?? []).map((finding) => `submission/${finding}-*/${name}`);
      return shards.length ? shards.join(" or ") : join(runDir, name);
    }
    const local = relative(realRoot, realTarget);
    const orchestration = local.split(sep)[0]?.toLowerCase() === ".clai-orchestration";
    return `${join(runDir, orchestration ? name : local)} (or shared/${name} if other children need it)`;
  }

  private allowedWorkingWrite(realTarget: string, parts: readonly string[], mkdir: boolean): boolean {
    if (mkdir && isAllowedContainerMkdir(parts)) return true;
    if (within(resolveReal(this.options.sharedDir), realTarget)) return true;
    if (isDraftEvidencePath(parts) || isDraftFindingsPath(parts)) return true;
    return this.ownsSurfaceFile(realTarget);
  }

  private allowedWrite(realTarget: string, mkdir: boolean): boolean {
    if (within(resolveReal(this.options.runDir), realTarget)) return true;
    const realRoot = resolveReal(this.options.targetDir);
    if (!within(realRoot, realTarget)) return false;
    const parts = relative(realRoot, realTarget).split(sep).filter(Boolean);
    const head = parts[0]?.toLowerCase() ?? "";
    if (head === ".git" || head === ".clai-orchestration") return false;
    if (this.options.role === "hacker_reporter") return this.inSubmission(realTarget);
    return WORKING_ROLES.has(this.options.role) && this.allowedWorkingWrite(realTarget, parts, mkdir);
  }

  private ownsSurfaceFile(realTarget: string): boolean {
    const surfacesDir = resolveReal(join(this.options.targetDir, "surfaces"));
    if (!samePath(dirname(realTarget), surfacesDir)) return false;
    return ownsSurfaceFileName(this.options.role, this.options.ownedSurfaceIds, basename(realTarget));
  }

  private inSubmission(realTarget: string): boolean {
    const submissionRoot = resolveReal(join(this.options.targetDir, "submission"));
    if (!within(submissionRoot, realTarget) || samePath(realTarget, submissionRoot)) return false;
    const number = findingNumber(relative(submissionRoot, realTarget).split(sep)[0] ?? "");
    if (number === undefined) return false;
    return (this.options.parentFindingIds ?? []).some((finding) => findingNumber(finding) === number);
  }
}
