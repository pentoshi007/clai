import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import {
  actionFromUrl,
  EngagementPolicyEngine,
  engagementActionsForToolCall,
  evaluateEngagementAction,
} from "../../safety/engagement-policy.js";
import { loadScopeForSession, scopeHasRules, scopeTargetStatus, type EngagementScope } from "../../store/scope.js";
import { outOfScopeToolMessage } from "../scope-context.js";
import { isCanonicalToolName } from "../../mcp/names.js";
import type { ToolCall } from "../../types.js";
import { findingNumber, ownsSurfaceFileName, type HackerSubagentRole } from "./hacker-types.js";
import { checkWorkspaceTarget, shellWrites } from "./write-boundary.js";

const MUTATIONS: ReadonlySet<string> = new Set(["fs.write", "fs.writeMany", "fs.edit", "fs.replaceLines", "fs.append", "fs.delete"]);
const SHELL_TOOLS: ReadonlySet<string> = new Set(["shell.exec", "terminal.start", "terminal.send"]);
const REMOTE_COMMAND = /\b(?:curl|wget|httpie|nmap|masscan|nikto|nuclei|ffuf|gobuster|sqlmap|hydra|metasploit|msfconsole|dig|nslookup|host|ping|traceroute|tracepath|nc|netcat|telnet|ssh|ftp|openssl\s+s_client)\b/i;
const URL_TEST = /https?:\/\/[^\s"'<>]+/i;
const CASE_INSENSITIVE_FS = process.platform === "win32" || process.platform === "darwin";
const noop = (): void => undefined;

const normPath = (value: string): string => {
  const plain = value.startsWith("\\\\?\\UNC\\") ? `\\\\${value.slice(8)}` : value.startsWith("\\\\?\\") ? value.slice(4) : value;
  return CASE_INSENSITIVE_FS ? plain.toLowerCase() : plain;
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

function mutationPaths(call: ToolCall): readonly string[] {
  const args = call.args ?? {};
  if (call.name === "fs.writeMany" && Array.isArray(args.files)) {
    return args.files
      .map((file) => (file && typeof file === "object" ? (file as Record<string, unknown>).path : undefined))
      .filter((path): path is string => typeof path === "string" && Boolean(path.trim()));
  }
  return typeof args.path === "string" && args.path.trim() ? [args.path] : [];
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

function urlHostKnown(url: string, scope: EngagementScope | undefined, knownHosts: ReadonlySet<string>): boolean {
  try {
    const action = actionFromUrl({ url, method: "GET", phase: "enumeration", capability: "passive" });
    if (knownHosts.has(normPath(action.target))) return true;
    return Boolean(scope && scopeHasRules(scope) && scopeTargetStatus(action.target, scope) === "authorized");
  } catch {
    return false;
  }
}

function shellCommandCall(call: ToolCall): ToolCall {
  if (call.name === "terminal.start") return { ...call, name: "shell.exec" };
  if (call.name !== "terminal.send") return call;
  return { name: "shell.exec", args: { command: String(call.args?.text ?? ""), ...(call.args?.cwd !== undefined ? { cwd: call.args.cwd } : {}) } };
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

function shellTargetAbsolutePath(target: { path: string; cwd: string; homeExpansion?: boolean }, fallbackRoot: string): string {
  if (target.homeExpansion) return resolve(homedir(), target.path);
  return resolve(target.cwd || fallbackRoot, target.path);
}

export function isMainAgentTargetCall(call: ToolCall, scope: EngagementScope | undefined, knownTargetHosts: readonly string[]): boolean {
  const known = new Set(knownTargetHosts.map((host) => normPath(host)));
  if (call.name === "web.fetch") {
    const url = typeof call.args.url === "string" ? call.args.url : "";
    return Boolean(url && urlHostKnown(url, scope, known));
  }
  if (call.name === "mcp.call") {
    const urls: string[] = [];
    collectUrls(call.args, urls);
    return urls.some((url) => urlHostKnown(url, scope, known));
  }
  return SHELL_TOOLS.has(call.name) && isOutboundTargetCall(call);
}

export class HackerScopeGuard {
  private readonly engine: EngagementPolicyEngine;

  constructor(private readonly options: HackerScopeGuardOptions) {
    this.engine = options.engine ?? new EngagementPolicyEngine();
  }

  async authorize(call: ToolCall): Promise<() => void> {
    if (MUTATIONS.has(call.name)) {
      for (const path of mutationPaths(call)) {
        await this.checkTarget(resolve(this.options.targetDir, path), false);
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
    if (SHELL_TOOLS.has(call.name)) return this.checkShell(call);
    return noop;
  }

  private scope(): Promise<EngagementScope | undefined> {
    return this.options.loadScope ? this.options.loadScope() : loadScopeForSession(this.options.sessionId);
  }

  private async checkShell(call: ToolCall): Promise<() => void> {
    await this.checkShellWrites(call);
    const actions = engagementActionsForToolCall(call);
    if (this.options.role === "hacker_reviewer" && actions.length) {
      throw new Error("hacker_reviewer is offline: outbound target network is blocked. Analyze retained evidence only.");
    }
    if (!actions.length) return noop;
    const scope = await this.scope();
    const releases: (() => void)[] = [];
    for (const action of actions) {
      const lease = this.engine.acquire(scope, action);
      if (!lease.decision.allowed) {
        for (const release of releases) release();
        throw new Error(outOfScopeToolMessage({ target: action.target, reason: lease.decision.reason, allowed: scope?.authorizedTargets }));
      }
      releases.push(lease.release);
    }
    return () => { for (const release of releases) release(); };
  }

  private async checkShellWrites(call: ToolCall): Promise<void> {
    const shell = shellCommandCall(call);
    const { targetDir, runDir } = this.options;
    const fallback = call.name === "terminal.send" ? runDir : targetDir;
    const windowsShell = this.options.windowsShell ?? process.platform === "win32";
    for (const target of shellWrites(shell, fallback, { windowsShell, unknownCwd: call.name === "terminal.send" })) {
      const group = target.mkdir && /^(.*?)\{([-\w]+(?:,[-\w]+)+)\}$/.exec(target.path);
      if (target.dynamic || (!group && /[{}]/.test(target.path))) {
        throw new Error(`Write denied: unresolved destination ${target.path}. Use a literal absolute path outside the main project folder, or a literal path under ${runDir} with a fixed cwd.`);
      }
      const paths = group ? group[2]!.split(",").map(name => group[1] + name) : [target.path];
      for (const path of paths) await this.checkTarget(shellTargetAbsolutePath({ ...target, path }, fallback), target.mkdir === true);
    }
  }

  private assertWebFetchScope(scope: EngagementScope | undefined, target: string): void {
    if (scope?.configurationError) {
      throw new Error(outOfScopeToolMessage({ target, reason: "engagement scope configuration is invalid or unreadable" }));
    }
    if (scope && scopeTargetStatus(target, scope) === "excluded") {
      throw new Error(outOfScopeToolMessage({ target, reason: `target is explicitly excluded: ${target}`, allowed: scope.authorizedTargets }));
    }
  }

  private async checkWebFetch(call: ToolCall): Promise<void> {
    const url = typeof call.args.url === "string" ? call.args.url : "";
    if (!url) return;
    const method = typeof call.args.method === "string" && call.args.method.trim() ? call.args.method.trim() : "GET";
    const action = actionFromUrl({ url, method, phase: "enumeration", capability: "passive" });
    const scope = await this.scope();
    this.assertWebFetchScope(scope, action.target);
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
    this.assertWebFetchScope(scope, action.target);
    if (this.options.role === "hacker_reviewer" && scope && scopeHasRules(scope) && scopeTargetStatus(action.target, scope) === "authorized") {
      throw new Error("hacker_reviewer is offline: contacting in-scope targets via MCP is blocked. Use retained evidence and public documentation only.");
    }
  }

  private async checkTarget(path: string, mkdir: boolean): Promise<void> {
    const absolute = resolve(path);
    const target = resolveReal(path);
    const realRoot = resolveReal(this.options.targetDir);
    const run = resolveReal(this.options.runDir);
    if (this.options.projectRoot) {
      const projectAbs = resolve(this.options.projectRoot);
      const projectReal = resolveReal(this.options.projectRoot);
      const projectInsideTarget = !samePath(projectReal, realRoot) && within(realRoot, projectReal);
      const governedByShard = within(realRoot, target) && !projectInsideTarget;
      if (!governedByShard && (within(projectAbs, absolute) || within(projectReal, target))) {
        throw new Error(`Write denied: ${path} is inside the main project folder ${this.options.projectRoot}.`);
      }
    }
    if (!within(resolve(this.options.targetDir), absolute) && !within(realRoot, target)) return;
    await checkWorkspaceTarget(this.options.targetDir, path);
    if (!this.allowedWrite(target, mkdir)) throw new Error(this.writeDeniedMessage(path));
    if (within(run, target)) {
      const local = relative(run, target);
      if ((!local && !mkdir) || /^(?:meta\.json|events\.jsonl|checkpoint-a\d+\.json|report-a\d+\.md)$/i.test(local)) {
        throw new Error(this.writeDeniedMessage(path));
      }
      return;
    }
    if (!mkdir && existsSync(path) && !this.ownsSurfaceFile(target) && this.options.role !== "hacker_reporter") {
      throw new Error(`Write denied: ${path} is existing shared work. Save a new copy under ${run}.`);
    }
  }

  private writeDeniedMessage(path: string): string {
    if (this.options.role === "hacker_reporter") {
      return `Write denied: ${path} is outside the shard owned by ${this.options.role}. Allowed: ${this.options.runDir}, owned submission/F-NN-*/, and paths outside the main project folder.`;
    }
    if (this.options.role === "hacker_reviewer") {
      return `Write denied: ${path} is outside the shard owned by ${this.options.role}. Allowed: ${this.options.runDir} and paths outside the main project folder.`;
    }
    return `Write denied: ${path} is protected or outside the shard owned by ${this.options.role}. Allowed: ${this.options.runDir}, shared/, evidence/ (except index.jsonl), findings/ drafts (except F-NN*), owned surfaces/S-*.md, and paths outside the main project folder.`;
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
