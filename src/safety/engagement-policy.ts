import { isIP } from "node:net";
import { canonicalScopePath, type ScopePhase } from "../store/scope-config.js";
import type { EngagementScope } from "../store/scope.js";
import { isAddressScopeRule, targetMatchesScopeRules } from "../store/scope-targets.js";
import { isReadOnlyShellCall } from "../tools/read-only-shell.js";
import { shellActionText } from "./shell-execution.js";
import { isBlockedAddress } from "../tools/web/ssrf-guard.js";
import type { ToolCall } from "../types.js";
import {
  isLoopbackScopeTarget,
  isScopeActive,
  normalizeScopeTarget,
  scopeHasRules,
  scopeTargetStatus,
  targetInScope,
} from "../store/scope.js";

export type ActionCapability =
  | "passive"
  | "active-enumeration"
  | "authentication"
  | "exploitation"
  | "persistence"
  | "destructive";

export type EngagementPhase = ScopePhase;

export interface EngagementAction {
  target: string;
  url?: string | undefined;
  port?: number | undefined;
  path?: string | undefined;
  method?: string | undefined;
  phase: EngagementPhase;
  capability: ActionCapability;
  redirectChain?: string[] | undefined;
  resolvedAddresses?: string[] | undefined;
  localProbe?: boolean | undefined;
  hostOverride?: string | undefined;
}

export interface PolicyDecision {
  allowed: boolean;
  reason: string;
  normalizedTarget: string;
  capability: ActionCapability;
  phase: EngagementPhase;
  exempt?: true;
}

function pathAllowed(path: string, paths: readonly string[]): boolean {
  const normalized = canonicalScopePath(path);
  if (!normalized) return false;
  return paths.some((pathRule) => {
    const prefix = canonicalScopePath(pathRule);
    if (!prefix) return false;
    return normalized === prefix || normalized.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`);
  });
}

export function isLocalDevProbeAction(action: EngagementAction): boolean {
  return Boolean(action.url) && action.localProbe !== false && !action.hostOverride &&
    action.capability === "passive" && isLoopbackScopeTarget(action.target) &&
    /^(?:GET|HEAD|OPTIONS)$/i.test(action.method ?? "GET");
}

function actionRestriction(target: string, scope: EngagementScope, action: EngagementAction): string | undefined {
  if (!targetInScope(target, scope)) return `target is not authorized: ${target}`;
  if (scope.allowedPhases?.length && !scope.allowedPhases.includes(action.phase)) return `phase is not authorized: ${action.phase}`;
  if (action.port !== undefined && scope.allowedPorts?.length && !scope.allowedPorts.includes(action.port)) return `port is not authorized: ${action.port}`;
  if (!action.url) return undefined;
  const method = (action.method ?? "GET").toUpperCase();
  if (scope.allowedMethods?.length && !scope.allowedMethods.some((item) => item.toUpperCase() === method)) return `HTTP method is not authorized: ${method}`;
  return httpPathRestriction(scope, action);
}

function httpPathRestriction(scope: EngagementScope, action: EngagementAction): string | undefined {
  if (scope.allowedPaths?.length && !pathAllowed(action.path ?? "/", scope.allowedPaths)) return `path is not authorized: ${action.path}`;
  const host = action.hostOverride;
  if (!host) return undefined;
  if (/[\s/\\@?#,]/.test(host) || !targetInScope(host, scope)) return "HTTP Host override is not authorized";
  return undefined;
}

function dnsRestriction(target: string, scope: EngagementScope, action: EngagementAction, exempt: boolean): string | undefined {
  const addresses = action.resolvedAddresses;
  if (!addresses) return undefined;
  if (!addresses.length) return "DNS resolution returned no addresses";
  const local = isLoopbackScopeTarget(target);
  const requiresAddressRule = !exempt && (isIP(target) !== 0 || scope.authorizedTargets.some(isAddressScopeRule));
  const denied = addresses.find((address) => !resolvedAddressAllowed(address, scope, local, requiresAddressRule));
  return denied === undefined ? undefined : `DNS address is excluded or not authorized: ${denied}`;
}

function resolvedAddressAllowed(address: string, scope: EngagementScope, local: boolean, requiresAddressRule: boolean): boolean {
  const ip = normalizeScopeTarget(address);
  if (!isIP(ip) || targetMatchesScopeRules(ip, scope.excludedTargets ?? [])) return false;
  if (local && !isLoopbackScopeTarget(ip)) return false;
  if (requiresAddressRule) return targetInScope(ip, scope);
  return local || (!isBlockedAddress(ip) && ip !== "::");
}

function redirectRestriction(scope: EngagementScope, action: EngagementAction, now: number): string | undefined {
  for (const url of action.redirectChain ?? []) {
    const hop = actionFromUrl({ url, method: action.method, phase: action.phase, capability: action.capability, localProbe: false });
    const decision = evaluateEngagementAction(scope, hop, now);
    if (!decision.allowed) return `redirect destination not authorized: ${decision.reason}`;
  }
  return undefined;
}

export function evaluateEngagementAction(
  scope: EngagementScope | undefined,
  action: EngagementAction,
  now = Date.now(),
): PolicyDecision {
  const target = normalizeScopeTarget(action.target);
  const decide = (allowed: boolean, reason: string): PolicyDecision => ({
    allowed,
    reason,
    normalizedTarget: target,
    capability: action.capability,
    phase: action.phase,
  });
  if (scope?.configurationError) return decide(false, "engagement scope configuration is invalid or unreadable");
  if (!scopeHasRules(scope)) return decide(true, "engagement scope disabled (no target rules)");
  const membership = scopeTargetStatus(target, scope);
  if (membership === "excluded") return decide(false, `target is explicitly excluded: ${target}`);
  const exempt = isLocalDevProbeAction(action) && membership === "unlisted";
  if (!exempt && !isScopeActive(scope, now)) return decide(false, "engagement scope is outside its time window");
  const restriction = (exempt ? undefined : actionRestriction(target, scope, action))
    ?? dnsRestriction(target, scope, action, exempt)
    ?? redirectRestriction(scope, action, now);
  if (restriction) return decide(false, restriction);
  if (exempt) return { ...decide(true, "local loopback probe — engagement scope does not apply"), exempt: true };
  return decide(true, "authorized by engagement scope");
}

export interface PolicyLease {
  decision: PolicyDecision;
  release: () => void;
}

export type ReadyPolicyLease = PolicyLease & { readonly waitedMs: number };

type EngagementLimit = "concurrency" | "rate";

interface ReadyWaiter {
  readonly scope: EngagementScope;
  readonly action: EngagementAction;
  readonly queuedAt: number;
  readonly grant: (lease: ReadyPolicyLease) => void;
}

const idleRelease = (): void => undefined;

const limitReached = (limit: EngagementLimit): string => `engagement ${limit} limit reached`;

function limitThatNeverFrees(scope: EngagementScope): EngagementLimit | undefined {
  if (scope.maxConcurrency !== undefined && scope.maxConcurrency < 1) return "concurrency";
  return scope.maxRate === 0 ? "rate" : undefined;
}

export class EngagementPolicyEngine {
  private tokens = Number.POSITIVE_INFINITY;
  private lastRefill: number | undefined;
  private active = 0;
  private readonly waiters: ReadyWaiter[] = [];
  private refillTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly now: () => number = Date.now) {}

  private charge(rate: number | undefined, now: number): boolean {
    if (rate === undefined) {
      this.tokens = Number.POSITIVE_INFINITY;
      this.lastRefill = undefined;
      return true;
    }
    const previous = this.lastRefill ?? now;
    const elapsedSeconds = Math.max(0, now - previous) / 1_000;
    const capacity = rate === 0 ? 0 : Math.max(1, rate);
    this.tokens = Math.min(capacity, this.tokens + elapsedSeconds * rate);
    this.lastRefill = Math.max(previous, now);
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }

  private admit(scope: EngagementScope, now: number): EngagementLimit | undefined {
    if (this.active >= (scope.maxConcurrency ?? Number.POSITIVE_INFINITY)) return "concurrency";
    return this.charge(scope.maxRate, now) ? undefined : "rate";
  }

  private lease(decision: PolicyDecision): PolicyLease {
    this.active += 1;
    let released = false;
    return {
      decision,
      release: () => {
        if (released) return;
        released = true;
        this.active -= 1;
        this.serveWaiters();
      },
    };
  }

  acquire(scope: EngagementScope | undefined, action: EngagementAction): PolicyLease {
    const now = this.now();
    const decision = evaluateEngagementAction(scope, action, now);
    if (!decision.allowed || !scope || decision.exempt) return { decision, release: idleRelease };
    const limit = this.admit(scope, now);
    if (limit) return { decision: { ...decision, allowed: false, reason: limitReached(limit) }, release: idleRelease };
    return this.lease(decision);
  }

  acquireReady(scope: EngagementScope | undefined, action: EngagementAction, signal: AbortSignal): Promise<ReadyPolicyLease> {
    if (signal.aborted) return Promise.reject(signal.reason);
    const now = this.now();
    const decision = evaluateEngagementAction(scope, action, now);
    if (!decision.allowed || !scope || decision.exempt) return Promise.resolve({ decision, release: idleRelease, waitedMs: 0 });
    const closed = limitThatNeverFrees(scope);
    if (closed) return Promise.resolve({ decision: { ...decision, allowed: false, reason: limitReached(closed) }, release: idleRelease, waitedMs: 0 });
    if (!this.waiters.length && !this.admit(scope, now)) return Promise.resolve({ ...this.lease(decision), waitedMs: 0 });
    return this.enqueue(scope, action, now, signal);
  }

  private enqueue(scope: EngagementScope, action: EngagementAction, queuedAt: number, signal: AbortSignal): Promise<ReadyPolicyLease> {
    return new Promise((resolve, reject) => {
      const cancel = () => {
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        this.serveWaiters();
        reject(signal.reason);
      };
      const waiter: ReadyWaiter = {
        scope, action, queuedAt,
        grant: (lease) => {
          signal.removeEventListener("abort", cancel);
          resolve(lease);
        },
      };
      signal.addEventListener("abort", cancel, { once: true });
      this.waiters.push(waiter);
      this.serveWaiters();
    });
  }

  private serveWaiters(): void {
    clearTimeout(this.refillTimer);
    this.refillTimer = undefined;
    for (let head = this.waiters[0]; head; head = this.waiters[0]) {
      const now = this.now();
      const decision = evaluateEngagementAction(head.scope, head.action, now);
      const limit = decision.allowed ? this.admit(head.scope, now) : undefined;
      if (limit) {
        if (limit === "rate") this.refillTimer = setTimeout(() => this.serveWaiters(), this.nextTokenMs(head.scope));
        return;
      }
      this.waiters.shift();
      const lease = decision.allowed ? this.lease(decision) : { decision, release: idleRelease };
      head.grant({ ...lease, waitedMs: now - head.queuedAt });
    }
  }

  private nextTokenMs(scope: EngagementScope): number {
    const rate = scope.maxRate ?? Number.POSITIVE_INFINITY;
    return Math.max(1, Math.ceil(((1 - this.tokens) / rate) * 1_000));
  }
}

export function actionFromUrl(input: {
  url: string;
  method?: string | undefined;
  phase?: EngagementPhase | undefined;
  capability?: ActionCapability | undefined;
  redirectChain?: string[] | undefined;
  resolvedAddresses?: string[] | undefined;
  localProbe?: boolean | undefined;
  hostOverride?: string | undefined;
}): EngagementAction {
  const parsed = safeParseUrl(input.url);
  const target = parsed?.hostname ?? hostnameFromLoose(input.url) ?? input.url;
  return {
    target,
    url: input.url,
    port: parsed?.port ? Number(parsed.port) : parsed?.protocol === "https:" ? 443 : 80,
    path: parsed?.pathname || "/",
    method: input.method ?? "GET",
    phase: input.phase ?? "enumeration",
    capability: input.capability ?? (/^(?:GET|HEAD|OPTIONS)$/i.test(input.method ?? "GET") ? "passive" : "active-enumeration"),
    redirectChain: input.redirectChain,
    resolvedAddresses: input.resolvedAddresses,
    localProbe: input.localProbe,
    hostOverride: input.hostOverride,
  };
}

function safeParseUrl(raw: string): URL | undefined {
  try {
    return new URL(raw);
  } catch {
    return undefined;
  }
}

function hostnameFromLoose(raw: string): string | undefined {
  const match = /https?:\/\/([a-z0-9.-]+)/i.exec(raw);
  return match?.[1]?.toLowerCase();
}

interface BareTarget {
  readonly target: string;
  readonly port?: number;
}

function bareTargets(command: string): BareTarget[] {
  return [...command.matchAll(
    /(?:^|[\s'"=(,@])((?:[a-z0-9-]+\.)+[a-z]{2,}|(?:\d{1,3}\.){3}\d{1,3})(?::(\d{1,5}))?(?=[\s'"),;]|$)/gi,
  )]
    .map((match) => {
      const target = match[1];
      if (!target) return undefined;
      const port = match[2] ? Number(match[2]) : undefined;
      return { target, ...(port !== undefined ? { port } : {}) };
    })
    .filter((candidate): candidate is BareTarget => candidate !== undefined);
}

export interface InteractiveEngagementState {
  readonly target?: string | undefined;
  readonly port?: number | undefined;
  readonly phase?: EngagementPhase | undefined;
  readonly capability?: ActionCapability | undefined;
}

export interface InteractiveEngagementAssessment {
  readonly state: InteractiveEngagementState;
  readonly effectful: boolean;
  readonly decision?: PolicyDecision | undefined;
}

function interactivePhase(text: string): Pick<InteractiveEngagementState, "phase" | "capability"> {
  if (/\b(?:rm\s+-rf|mkfs|hashdump|migrate|portfwd|persistence|autoroute)\b/i.test(text)) {
    return { phase: "post-exploitation", capability: "destructive" };
  }
  if (/\b(?:use\s+(?:exploit|payload)\/|exploit|payload|meterpreter|reverse.shell|shell\b)\b/i.test(text)) {
    return { phase: "exploitation", capability: "exploitation" };
  }
  if (/\b(?:login|auth|password|credential|hydra)\b/i.test(text)) {
    return { phase: "authentication", capability: "authentication" };
  }
  if (/\b(?:msfconsole|use\s+auxiliary\/|scanner|nmap|masscan|check\b)\b/i.test(text)) {
    return { phase: "enumeration", capability: "active-enumeration" };
  }
  return {};
}

export function advanceInteractiveEngagementState(
  current: InteractiveEngagementState,
  text: string,
): InteractiveEngagementState {
  const rhost = /\bset\s+RHOSTS?\s+([^\s;]+)/i.exec(text)?.[1];
  const explicitTarget = rhost?.replace(/^https?:\/\//i, "").replace(/:\d+$/, "");
  const candidate = bareTargets(text).at(-1);
  const rport = /\bset\s+RPORT\s+(\d{1,5})\b/i.exec(text)?.[1];
  const explicitPort = rport ? Number(rport) : candidate?.port;
  const inferred = interactivePhase(text);
  return {
    ...(current.target ? { target: current.target } : {}),
    ...(current.port !== undefined ? { port: current.port } : {}),
    ...(current.phase ? { phase: current.phase } : {}),
    ...(current.capability ? { capability: current.capability } : {}),
    ...(candidate?.target ? { target: candidate.target } : {}),
    ...(explicitTarget ? { target: explicitTarget } : {}),
    ...(explicitPort !== undefined && explicitPort >= 1 && explicitPort <= 65_535
      ? { port: explicitPort }
      : {}),
    ...inferred,
  };
}

export function evaluateInteractiveEngagementInput(
  scope: EngagementScope | undefined,
  current: InteractiveEngagementState,
  text: string,
  now = Date.now(),
): InteractiveEngagementAssessment {
  const state = advanceInteractiveEngagementState(current, text);
  const effectful = /^(?:run|exploit|check|connect|open|sessions?\s+-i|shell|execute|download|upload|hashdump|migrate|route|portfwd)\b/i.test(
    text.trim(),
  );
  if (!effectful || !(scope?.configurationError || scopeHasRules(scope))) return { state, effectful };
  if (!state.target) {
    return {
      state,
      effectful,
      decision: {
        allowed: false,
        reason: "interactive effect has no bound authorized target",
        normalizedTarget: "",
        capability: state.capability ?? "exploitation",
        phase: state.phase ?? "exploitation",
      },
    };
  }
  const action: EngagementAction = {
    target: state.target,
    ...(state.port !== undefined ? { port: state.port } : {}),
    path: "/",
    method: "GET",
    phase: state.phase ?? "exploitation",
    capability: state.capability ?? "exploitation",
  };
  return {
    state,
    effectful,
    decision: evaluateEngagementAction(scope, action, now),
  };
}

function engagementCommand(call: ToolCall): string | undefined {
  if (call.name !== "shell.exec" && call.name !== "terminal.start" && call.name !== "terminal.send") return;
  if (isReadOnlyShellCall(call)) return;
  const command = call.name === "terminal.send" ? call.args.text : call.args.command;
  return shellActionText(String(command ?? ""));
}

export function engagementActionForToolCall(call: ToolCall): EngagementAction | undefined {
  const command = engagementCommand(call);
  return command ? shellEngagementAction(call, command) : undefined;
}

function shellDestinations(call: ToolCall, command: string) {
  const urlToken = command.match(/https?:\/\/[^\s'"<>]+/i)?.[0];
  const parsedUrl = urlToken ? safeParseUrl(urlToken) : undefined;
  const namesRemoteTarget =
    Boolean(parsedUrl) ||
    call.name === "terminal.send" ||
    /\b(?:curl|wget|httpie|nmap|masscan|nikto|nuclei|ffuf|gobuster|sqlmap|hydra|metasploit|msfconsole|dig|nslookup|host|ping|traceroute|tracepath|nc|netcat|telnet|ssh|ftp|openssl\s+s_client|rm\s+-rf|mkfs|shutdown|reboot|crontab|launchctl|systemctl\s+enable|schtasks|reverse.shell|exploit|payload)\b/i.test(command);

  const candidates = namesRemoteTarget ? bareTargets(command) : [];
  return { candidates, url: urlToken, parsedUrl };
}

function shellIntent(command: string): Pick<EngagementAction, "phase" | "capability"> {
  const destructive = /\b(?:rm\s+-rf|mkfs|dd\s+if=|shutdown|reboot|drop\s+(?:database|table)|delete\s+from)\b/i.test(command);
  const persistence = /\b(?:crontab|launchctl|systemctl\s+enable|schtasks|authorized_keys|startup|persistence)\b/i.test(command);
  const exploitation = /\b(?:sqlmap|hydra|metasploit|msfconsole|exploit|payload|reverse.shell|csrf|xss|union\s+select)\b/i.test(command);
  const authentication = /\b(?:login|auth|password|credential|jwt|session|hydra)\b/i.test(command);
  if (destructive) return { phase: "post-exploitation", capability: "destructive" };
  if (persistence) return { phase: "post-exploitation", capability: "persistence" };
  if (exploitation) return { phase: "exploitation", capability: "exploitation" };
  if (authentication) return { phase: "authentication", capability: "authentication" };
  return { phase: "enumeration", capability: "active-enumeration" };
}

function shellEngagementAction(call: ToolCall, command: string): EngagementAction | undefined {
  const { candidates, url, parsedUrl } = shellDestinations(call, command);
  const bareTarget = candidates.at(-1);
  const target = parsedUrl?.hostname ?? bareTarget?.target;
  if (!target) return;
  const method = /\bcurl\b[^\n]*\s-X\s+([A-Z]+)/i.exec(command)?.[1] ?? "GET";
  const localRead = isLoopbackScopeTarget(target) && /^(?:GET|HEAD|OPTIONS)$/i.test(method);
  if (localRead && candidates.every(candidate => isLoopbackScopeTarget(candidate.target))) return;
  const action = { target, method, ...shellIntent(command) };
  if (!parsedUrl) return { ...action, port: bareTarget?.port };
  const port = Number(parsedUrl.port || (parsedUrl.protocol === "https:" ? 443 : 80));
  return { ...action, url, port, path: parsedUrl.pathname };
}

export function engagementActionsForToolCall(
  call: ToolCall,
): EngagementAction[] {
  const command = engagementCommand(call);
  if (!command) return [];
  const primary = shellEngagementAction(call, command);
  if (!primary) return [];
  const urlTargets = [...command.matchAll(/https?:\/\/[^\s'"<>]+/gi)]
    .map((match): BareTarget | undefined => {
      const parsed = safeParseUrl(match[0]);
      if (!parsed) return undefined;
      return {
        target: parsed.hostname,
        port: Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80)),
      };
    })
    .filter((candidate): candidate is BareTarget => candidate !== undefined);
  const acceptsMultipleBareTargets =
    call.name === "terminal.send" ||
    /\b(?:nmap|masscan|nuclei|nikto|ffuf|gobuster|dig|nslookup|ping|traceroute|tracepath)\b/i.test(command);
  const candidates = acceptsMultipleBareTargets ? bareTargets(command) : [];
  const distinct = new Map<string, BareTarget>();
  for (const candidate of [
    ...urlTargets,
    ...candidates,
    {
      target: primary.target,
      ...(primary.port !== undefined ? { port: primary.port } : {}),
    },
  ]) {
    const normalized = candidate.target.trim();
    if (!normalized) continue;
    const key = `${normalized}\u0000${candidate.port ?? ""}`;
    distinct.set(key, { ...candidate, target: normalized });
  }
  return [...distinct.values()].map((candidate) =>
    candidate.target === primary.target && candidate.port === primary.port
      ? primary
      : {
          ...primary,
          target: candidate.target,
          url: undefined,
          port: candidate.port,
          path: "/",
        },
  );
}
