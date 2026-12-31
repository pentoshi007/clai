import { createHash } from "node:crypto";
import type { CapabilityEntry } from "../hacker-types.js";

export const CHAIN_VERBS: readonly string[] = Object.freeze([
  "read_file", "write_file", "read_source", "read_database", "request_internal", "run_script_in_browser",
  "read_other_user_data", "know_credential", "know_signing_key", "act_as_user", "act_as_admin",
  "execute_command", "redirect_user", "read_secret", "write_data", "delete_data", "impersonate",
]);

export type FactProvenance = "confirmed" | "inferred" | "negative" | "target_response";

export interface ChainFact {
  readonly id: string;
  readonly vulnClass: string;
  readonly host: string;
  readonly provenance: FactProvenance;
  readonly evidence: string;
  readonly evidenceVersion?: number | undefined;
}

export interface ChainNode {
  readonly id: string;
  readonly verb: string;
  readonly host: string;
  readonly evidence: string;
  readonly evidenceVersion: number;
}

export interface ChainMatch {
  readonly chainId: string;
  readonly ruleId: string;
  readonly title: string;
  readonly from: ChainNode;
  readonly to: ChainNode;
  readonly crossHost: boolean;
}

export interface ChainGraphResult {
  readonly unlockedChains: readonly ChainMatch[];
  readonly gapChains: readonly ChainMatch[];
}

export interface AttemptedChain {
  readonly chainId: string;
  readonly evidenceVersion: number;
}

interface ChainRule {
  readonly id: string;
  readonly title: string;
  readonly from: string;
  readonly to: string;
}

const RULES: readonly ChainRule[] = Object.freeze([
  { id: "ssrf-internal-admin", title: "SSRF to internal admin access", from: "request_internal", to: "act_as_admin" },
  { id: "open-redirect-oauth", title: "Open redirect to OAuth credential theft", from: "redirect_user", to: "know_credential" },
  { id: "exposed-key-jwt", title: "Exposed signing key to session forgery", from: "know_signing_key", to: "act_as_user" },
  { id: "idor-info-leak", title: "IDOR plus info leak to account takeover", from: "read_other_user_data", to: "know_credential" },
  { id: "file-read-source", title: "File read to source disclosure", from: "read_file", to: "read_source" },
  { id: "source-credential", title: "Source disclosure to credential access", from: "read_source", to: "know_credential" },
  { id: "credential-admin", title: "Credential to admin access", from: "know_credential", to: "act_as_admin" },
  { id: "browser-script-data", title: "Browser script execution to cross-user data", from: "run_script_in_browser", to: "read_other_user_data" },
  { id: "command-persistence", title: "Command execution to persistence", from: "execute_command", to: "write_file" },
  { id: "database-credential", title: "Database read to credential access", from: "read_database", to: "know_credential" },
]);

const CLASS_VERBS: Readonly<Record<string, string>> = Object.freeze({
  ssrf: "request_internal",
  open_redirect: "redirect_user",
  exposed_key: "know_signing_key",
  leaked_secret: "know_credential",
  idor: "read_other_user_data",
  info_leak: "read_other_user_data",
  file_read: "read_file",
  source_disclosure: "read_source",
  xss: "run_script_in_browser",
  rce: "execute_command",
  sqli: "read_database",
  jwt: "act_as_user",
  auth_bypass: "act_as_user",
  privilege_escalation: "act_as_admin",
});

const normalizeClass = (value: string): string => value.trim().toLowerCase().replace(/[\s-]+/g, "_");

function chainId(ruleId: string, fromId: string, toId: string): string {
  return createHash("sha256").update(`${ruleId}:${fromId}->${toId}`).digest("hex").slice(0, 12);
}

function factNodes(facts: readonly ChainFact[]): ChainNode[] {
  return facts
    .filter((fact) => fact.provenance === "confirmed")
    .flatMap((fact) => {
      const verb = CLASS_VERBS[normalizeClass(fact.vulnClass)];
      return verb ? [{ id: fact.id, verb, host: fact.host, evidence: fact.evidence, evidenceVersion: fact.evidenceVersion ?? 1 }] : [];
    });
}

function capabilityNodes(capabilities: readonly CapabilityEntry[]): { held: ChainNode[]; required: ChainNode[] } {
  const held: ChainNode[] = [];
  const required: ChainNode[] = [];
  for (const capability of capabilities) {
    const verb = normalizeClass(capability.verb);
    const node: ChainNode = { id: capability.id, verb, host: capability.host, evidence: capability.evidence, evidenceVersion: 1 };
    if (capability.status === "held") held.push(node);
    else if (capability.status === "required") required.push(node);
  }
  return { held, required };
}

function muted(chain: ChainMatch, attempted: readonly AttemptedChain[]): boolean {
  const record = attempted.find((entry) => entry.chainId === chain.chainId);
  return Boolean(record && record.evidenceVersion >= Math.max(chain.from.evidenceVersion, chain.to.evidenceVersion));
}

function makeMatch(rule: ChainRule, from: ChainNode, to: ChainNode): ChainMatch {
  return {
    chainId: chainId(rule.id, from.id, to.id), ruleId: rule.id, title: rule.title, from, to,
    crossHost: from.host.toLowerCase() !== to.host.toLowerCase(),
  };
}

function ruleChains(rule: ChainRule, held: readonly ChainNode[], required: readonly ChainNode[], attempted: readonly AttemptedChain[]): { unlocked: ChainMatch[]; gaps: ChainMatch[] } {
  const unlocked: ChainMatch[] = [];
  const gaps: ChainMatch[] = [];
  for (const from of held.filter((node) => node.verb === rule.from)) {
    for (const to of held.filter((node) => node.verb === rule.to && node.id !== from.id)) {
      const match = makeMatch(rule, from, to);
      if (!muted(match, attempted)) unlocked.push(match);
    }
    for (const to of required.filter((node) => node.verb === rule.to)) {
      const match = makeMatch(rule, from, to);
      if (!muted(match, attempted)) gaps.push(match);
    }
  }
  return { unlocked, gaps };
}

export function buildChainGraph(input: {
  readonly facts: readonly ChainFact[];
  readonly capabilities: readonly CapabilityEntry[];
  readonly attempted?: readonly AttemptedChain[] | undefined;
}): ChainGraphResult {
  const { held, required } = capabilityNodes(input.capabilities);
  const heldNodes = [...held, ...factNodes(input.facts)];
  const parts = RULES.map((rule) => ruleChains(rule, heldNodes, required, input.attempted ?? []));
  return {
    unlockedChains: Object.freeze(parts.flatMap((part) => part.unlocked)),
    gapChains: Object.freeze(parts.flatMap((part) => part.gaps)),
  };
}
