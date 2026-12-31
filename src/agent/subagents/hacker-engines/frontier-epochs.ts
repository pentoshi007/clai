import type { FrontierCell } from "../hacker-types.js";

export const MAX_COVERAGE_EPOCHS = 3;
export const MAX_BLIND_SPOT_RETRIES = 1;

export type BlindSpotKind = "unprobed_route" | "anon_only_sensitive" | "unconsumed_delta" | "untested_vhost" | "untested_principal";

export interface BlindSpot {
  readonly key: string;
  readonly kind: BlindSpotKind;
  readonly surfaceId: string;
  readonly host: string;
  readonly routeTemplate: string;
}

export type ArtifactPartStatus = "done" | "blocked" | "not_applicable";

export interface DiscoveryArtifact {
  readonly wordlist: ArtifactPartStatus;
  readonly nestedPaths: ArtifactPartStatus;
  readonly parameters: ArtifactPartStatus;
  readonly methodMatrix: ArtifactPartStatus;
  readonly docsJs: ArtifactPartStatus;
}

const SENSITIVE_RISK: ReadonlySet<string> = new Set(["auth", "admin", "sensitive", "critical", "high"]);

function blindSpotKind(cell: FrontierCell): BlindSpotKind | undefined {
  if (cell.status === "open") {
    if (cell.vector.toLowerCase() === "vhost") return "untested_vhost";
    if (cell.identity.toLowerCase() === "secondary" || cell.identity.toLowerCase() === "principal") return "untested_principal";
    return "unprobed_route";
  }
  if (cell.status === "partial") return "unconsumed_delta";
  if (cell.status === "covered" && cell.identity.toLowerCase() === "anonymous" && SENSITIVE_RISK.has(cell.riskClass.toLowerCase())) {
    return "anon_only_sensitive";
  }
  return undefined;
}

export function computeBlindSpots(cells: readonly FrontierCell[]): readonly BlindSpot[] {
  return Object.freeze(cells.flatMap((cell) => {
    const kind = blindSpotKind(cell);
    return kind ? [{ key: `${kind}:${cell.key}`, kind, surfaceId: cell.surfaceId, host: cell.host, routeTemplate: cell.routeTemplate }] : [];
  }));
}

export function canRetryBlindSpot(key: string, attempts: ReadonlyMap<string, number>): boolean {
  return (attempts.get(key) ?? 0) < MAX_BLIND_SPOT_RETRIES;
}

export function recordBlindSpotAttempt(key: string, attempts: Map<string, number>): number {
  const next = (attempts.get(key) ?? 0) + 1;
  attempts.set(key, next);
  return next;
}

export function advanceEpoch(input: {
  readonly epoch: number;
  readonly maxEpochs?: number | undefined;
  readonly cells: readonly FrontierCell[];
}): { readonly epoch: number; readonly frozen: boolean; readonly late: readonly FrontierCell[] } {
  const maxEpochs = input.maxEpochs ?? MAX_COVERAGE_EPOCHS;
  const frozen = input.epoch >= maxEpochs;
  const late = input.cells.filter((cell) => cell.late || (frozen && cell.epoch > input.epoch));
  return { epoch: frozen ? input.epoch : input.epoch + 1, frozen, late: Object.freeze(late) };
}

export function discoveryArtifactComplete(artifact: DiscoveryArtifact): boolean {
  return Object.values(artifact).every((status) => status === "done" || status === "blocked" || status === "not_applicable");
}

export function routeExhaustionAllowed(artifact: DiscoveryArtifact): boolean {
  return discoveryArtifactComplete(artifact) && Object.values(artifact).some((status) => status === "done");
}
