import { findingNumber, HACKER_ORCHESTRATION_DEFAULTS, type HackerSubagentRole, type PhaseLane, type SurfacePartition, type TargetScopeClaim } from "./hacker-types.js";

export interface LeaseRecord {
  readonly childId: string;
  readonly role: HackerSubagentRole;
  readonly targetDir?: string | undefined;
  readonly targetScope: TargetScopeClaim;
  readonly parentFindingIds?: readonly string[] | undefined;
  readonly phaseLane: PhaseLane;
  readonly acquiredAt: number;
}

export interface LeaseAcquireOptions {
  readonly targetDir?: string | undefined;
  readonly phaseLane?: PhaseLane | undefined;
  readonly pendingPartitions?: readonly SurfacePartition[] | undefined;
  readonly parentFindingIds?: readonly string[] | undefined;
  readonly now?: number | undefined;
}

export interface LeaseRegistryOptions {
  readonly onChange?: ((leases: readonly LeaseRecord[]) => void) | undefined;
  readonly now?: (() => number) | undefined;
}

interface ScopeClaimOwner {
  readonly role: HackerSubagentRole;
  readonly targetScope: TargetScopeClaim;
  readonly parentFindingIds?: readonly string[] | undefined;
}

const normalized = (value: string): string => value.trim().toLowerCase();

const intersection = (left: readonly string[], right: readonly string[]): string[] => {
  const keys = new Set(left.map(normalized));
  return right.filter((entry) => keys.has(normalized(entry)));
};

const normalizePrefix = (value: string): string => {
  const raw = normalized(value);
  if (!raw || raw === "/") return "/";
  if (raw === "/*") return "/*";
  return raw.replace(/\/+$/, "") || "/";
};

const singlePrefixOverlaps = (a: string, b: string): boolean => {
  const x = normalizePrefix(a);
  const y = normalizePrefix(b);
  if (x === "/*" || y === "/*" || x === y) return true;
  if (x === "/" || y === "/") return false;
  return x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
};

const firstOverlappingPrefix = (
  left: readonly string[],
  right: readonly string[],
): { readonly left: string; readonly right: string } | undefined => {
  if (!left.length || !right.length) return undefined;
  for (const a of left) {
    for (const b of right) {
      if (singlePrefixOverlaps(a, b)) return { left: a, right: b };
    }
  }
  return undefined;
};

const prefixesOverlap = (left: readonly string[], right: readonly string[]): boolean =>
  firstOverlappingPrefix(left, right) !== undefined;

const familiesOverlap = (left: readonly string[], right: readonly string[]): string | undefined => {
  if (!left.length || !right.length) return undefined;
  return intersection(left, right)[0];
};

function sharedFindingConflict(left: ScopeClaimOwner, right: ScopeClaimOwner): string | undefined {
  if (left.role !== "hacker_reporter" || right.role !== "hacker_reporter") return undefined;
  const leftIds = new Set((left.parentFindingIds ?? []).map((id) => findingNumber(id) ?? id.trim().toUpperCase()));
  for (const id of right.parentFindingIds ?? []) {
    const key = findingNumber(id) ?? id.trim().toUpperCase();
    if (leftIds.has(key)) return `finding:${id}`;
  }
  return undefined;
}

export function hackerScopeConflict(left: ScopeClaimOwner, right: ScopeClaimOwner): string | undefined {
  if (left.role === "hacker_reviewer" || right.role === "hacker_reviewer") return undefined;
  return sharedFindingConflict(left, right) ?? targetScopesOverlap(left.targetScope, right.targetScope);
}

function hostConflict(left: TargetScopeClaim, right: TargetScopeClaim): string | undefined {
  const hosts = intersection(left.hosts, right.hosts);
  if (!hosts.length) return undefined;
  const pair = firstOverlappingPrefix(left.routePrefixes, right.routePrefixes);
  const family = familiesOverlap(left.vulnFamilies, right.vulnFamilies);
  if (pair && family) {
    return `host:${hosts[0]} (route ${pair.left} vs ${pair.right}, family ${family})`;
  }
  return undefined;
}

function mutatingHostConflict(left: TargetScopeClaim, right: TargetScopeClaim, hosts: readonly string[]): string | undefined {
  if (left.accountIds.length || right.accountIds.length || !hosts.length) return undefined;
  const disruptive = left.leaseMode === "disruptive" || right.leaseMode === "disruptive";
  const wholeHost = !left.routePrefixes.length || !right.routePrefixes.length;
  if (disruptive || wholeHost || prefixesOverlap(left.routePrefixes, right.routePrefixes)) {
    return `host-state:${hosts[0]}`;
  }
  return undefined;
}

export function targetScopesOverlap(left: TargetScopeClaim, right: TargetScopeClaim): string | undefined {
  const surfaces = intersection(left.surfaceIds, right.surfaceIds);
  if (surfaces.length) return `surface:${surfaces[0]}`;
  const host = hostConflict(left, right);
  if (host) return host;
  const mutating = left.leaseMode !== "read_only" || right.leaseMode !== "read_only";
  if (!mutating) return undefined;
  const hosts = intersection(left.hosts, right.hosts);
  const accounts = intersection(left.accountIds, right.accountIds);
  if (accounts.length) return `account:${accounts[0]}`;
  return mutatingHostConflict(left, right, hosts);
}

function sameAccountSet(scope: TargetScopeClaim, accountIds: readonly string[]): boolean {
  return accountIds.every((id) => scope.accountIds.some((entry) => normalized(entry) === normalized(id)))
    && scope.accountIds.length === accountIds.length;
}

function disruptiveBlocked(
  incoming: { targetScope: TargetScopeClaim; phaseLane: PhaseLane },
  leases: readonly LeaseRecord[],
  pending: readonly SurfacePartition[],
): string | undefined {
  if (incoming.phaseLane !== "disruptive_tail") return undefined;
  const live = leases.find((lease) => lease.phaseLane !== "disruptive_tail" && barrierScopeOverlap(lease.targetScope, incoming.targetScope));
  if (live) return `disruptive_tail blocked by live ${live.role} ${live.childId}`;
  const liveIds = new Set(leases.map((lease) => lease.childId));
  const queued = pending.find((partition) => partition.phaseLane !== "disruptive_tail" && partitionBlocksBarrier(partition, liveIds) && barrierScopeOverlap(partition.targetScope, incoming.targetScope));
  return queued ? `disruptive_tail blocked by pending partition ${queued.id}` : undefined;
}

function partitionBlocksBarrier(partition: SurfacePartition, liveIds: ReadonlySet<string>): boolean {
  if (partition.status === "queued") return true;
  return partition.status === "assigned" && partition.assignedChildId !== undefined && liveIds.has(partition.assignedChildId);
}

function barrierScopeOverlap(left: TargetScopeClaim, right: TargetScopeClaim): boolean {
  const accounts = new Set(left.accountIds.map(normalized));
  const accountsOverlap = accounts.size > 0 && right.accountIds.some((id) => accounts.has(normalized(id)));
  const hostsOverlap = left.hosts.some((host) => right.hosts.some((entry) => normalized(entry) === normalized(host)));
  return right.accountIds.length ? accountsOverlap : hostsOverlap;
}

function exclusiveConflict(incoming: { targetScope: TargetScopeClaim }, leases: readonly LeaseRecord[]): string | undefined {
  if (incoming.targetScope.requiresBrowser) {
    const holder = leases.find((lease) => lease.targetScope.requiresBrowser);
    if (holder) return `browser lease held by ${holder.childId}`;
  }
  if (incoming.targetScope.requiresOtpMail) {
    const holder = leases.find((lease) => lease.targetScope.requiresOtpMail);
    if (holder) return `otp_mail lease held by ${holder.childId}`;
  }
  return undefined;
}

function roleCap(role: HackerSubagentRole, userLimit: number): number {
  const limit = Math.max(1, userLimit);
  switch (role) {
    case "hacker_recon": return HACKER_ORCHESTRATION_DEFAULTS.maxConcurrentRecon;
    case "hacker_tester": return limit;
    case "hacker_reviewer": return HACKER_ORCHESTRATION_DEFAULTS.maxConcurrentReviewer;
    case "hacker_validator": return Math.min(HACKER_ORCHESTRATION_DEFAULTS.maxConcurrentValidator, limit);
    case "hacker_reporter": return Math.min(HACKER_ORCHESTRATION_DEFAULTS.maxConcurrentReporters, limit);
  }
}

export class HackerLeaseRegistry {
  private readonly leases = new Map<string, LeaseRecord>();
  private readonly onChange: ((leases: readonly LeaseRecord[]) => void) | undefined;
  private readonly clock: () => number;

  constructor(options: LeaseRegistryOptions = {}) {
    this.onChange = options.onChange;
    this.clock = options.now ?? Date.now;
  }

  list(): readonly LeaseRecord[] {
    return Object.freeze([...this.leases.values()]);
  }

  get(childId: string): LeaseRecord | undefined {
    return this.leases.get(childId);
  }

  assertRoleCapacity(role: HackerSubagentRole, userLimit: number, incomingScope?: TargetScopeClaim, selfId?: string): void {
    const active = [...this.leases.values()].filter((lease) => lease.role === role && lease.childId !== selfId);
    const limit = Math.max(1, userLimit);
    const cap = role === "hacker_recon" && this.disjointRecon(active, incomingScope)
      ? Math.min(HACKER_ORCHESTRATION_DEFAULTS.maxConcurrentRecon + 2, limit)
      : roleCap(role, limit);
    if (active.length >= cap) {
      throw new Error(`Role capacity reached: ${role} allows at most ${cap} concurrent child${cap === 1 ? "" : "ren"}.`);
    }
  }

  private disjointRecon(active: readonly LeaseRecord[], incomingScope?: TargetScopeClaim): boolean {
    if (!incomingScope?.surfaceIds.length) return false;
    const surfaces = new Set(incomingScope.surfaceIds.map(normalized));
    return active.every((lease) => lease.targetScope.surfaceIds.every((id) => !surfaces.has(normalized(id))));
  }

  private assertLeaseAvailable(incoming: ScopeClaimOwner, phaseLane: PhaseLane, others: readonly LeaseRecord[], options: LeaseAcquireOptions): void {
    const exclusive = exclusiveConflict(incoming, others);
    if (exclusive) throw new Error(`Exclusive lease unavailable: ${exclusive}.`);
    const barrier = disruptiveBlocked({ targetScope: incoming.targetScope, phaseLane }, others, options.pendingPartitions ?? []);
    if (barrier) throw new Error(`Lease blocked: ${barrier}.`);
    const conflict = others.map((lease) => ({ lease, key: hackerScopeConflict(lease, incoming) })).find((entry) => entry.key);
    if (conflict) {
      throw new Error(`Target scope overlaps running ${conflict.lease.role} "${conflict.lease.childId}" at ${conflict.key}. Give each child a disjoint targetScope.`);
    }
  }

  acquire(childId: string, role: HackerSubagentRole, targetScope: TargetScopeClaim, options: LeaseAcquireOptions = {}): LeaseRecord {
    const previous = this.leases.get(childId);
    const others = [...this.leases.values()].filter((lease) => lease.childId !== childId);
    const phaseLane = options.phaseLane ?? (targetScope.requiresBrowser ? "browser" : "standard");
    const incoming: ScopeClaimOwner = { role, targetScope, ...(options.parentFindingIds ? { parentFindingIds: options.parentFindingIds } : {}) };
    this.assertLeaseAvailable(incoming, phaseLane, others, options);
    const record: LeaseRecord = Object.freeze({
      childId, role, targetScope, phaseLane,
      acquiredAt: previous && sameAccountSet(previous.targetScope, targetScope.accountIds) ? previous.acquiredAt : options.now ?? this.clock(),
      ...(options.targetDir ? { targetDir: options.targetDir } : {}),
      ...(options.parentFindingIds ? { parentFindingIds: Object.freeze([...options.parentFindingIds]) } : {}),
    });
    this.leases.set(childId, record);
    this.changed();
    return record;
  }

  release(childId: string): boolean {
    if (!this.leases.delete(childId)) return false;
    this.changed();
    return true;
  }

  reconcile(liveChildIds: readonly string[]): readonly string[] {
    const live = new Set(liveChildIds);
    const released = [...this.leases.keys()].filter((childId) => !live.has(childId));
    for (const childId of released) this.leases.delete(childId);
    if (released.length) this.changed();
    return Object.freeze(released);
  }

  clear(): void {
    if (!this.leases.size) return;
    this.leases.clear();
    this.changed();
  }

  private changed(): void {
    this.onChange?.(this.list());
  }
}
