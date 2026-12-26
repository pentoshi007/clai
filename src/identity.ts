export const IDENTITIES = ["developer", "hacker"] as const;

export type Identity = (typeof IDENTITIES)[number];

export const DEFAULT_IDENTITY: Identity = "developer";

export interface IdentityMeta {
  readonly id: Identity;
  readonly label: string;
  readonly shortLabel: string;
  readonly description: string;
  readonly taglineWide: string;
  readonly taglineNarrow: string;
  readonly aliases: readonly string[];
}

export const IDENTITY_META: Readonly<Record<Identity, IdentityMeta>> = {
  developer: {
    id: "developer",
    label: "Developer",
    shortLabel: "DEV",
    description: "Software engineering, debugging, architecture, and builds",
    taglineWide: "AI coding agent for the terminal · ask, plan & agent modes",
    taglineNarrow: "AI coding agent",
    aliases: ["dev", "developer", "code", "coding"],
  },
  hacker: {
    id: "hacker",
    label: "Hacker",
    shortLabel: "HACK",
    description: "Autonomous security assessment, bug bounty, VAPT, and red team",
    taglineWide: "Autonomous security & pentest agent · ask, plan & agent modes",
    taglineNarrow: "Autonomous security agent",
    aliases: ["hacker", "hack", "operator", "op", "sec", "security", "red", "redteam", "pentest", "hunter"],
  },
};

export function isIdentity(value: unknown): value is Identity {
  return typeof value === "string" && (IDENTITIES as readonly string[]).includes(value);
}

export function normalizeIdentity(input: string | undefined): Identity | undefined {
  if (input === undefined) return undefined;
  const normalized = input.trim().toLowerCase();
  if (!normalized) return undefined;
  for (const identity of IDENTITIES) {
    if (identity === normalized || IDENTITY_META[identity].aliases.includes(normalized)) return identity;
  }
  return undefined;
}

export function resolveIdentity(input: unknown): Identity {
  return typeof input === "string" ? (normalizeIdentity(input) ?? DEFAULT_IDENTITY) : DEFAULT_IDENTITY;
}

export function nextIdentity(current: Identity): Identity {
  return current === "developer" ? "hacker" : "developer";
}

export function identityMeta(identity: Identity): IdentityMeta {
  return IDENTITY_META[identity];
}
