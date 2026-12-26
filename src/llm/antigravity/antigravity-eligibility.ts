import { ProviderError } from "../http.js";

export interface AntigravityIneligibleTier {
  readonly tierId?: string | undefined;
  readonly tierName?: string | undefined;
  readonly reasonCode?: string | undefined;
  readonly reasonMessage?: string | undefined;
  readonly validationErrorMessage?: string | undefined;
  readonly validationUrlLinkText?: string | undefined;
  readonly validationUrl?: string | undefined;
  readonly validationLearnMoreLinkText?: string | undefined;
  readonly validationLearnMoreUrl?: string | undefined;
}

export class AntigravityEligibilityError extends ProviderError {
  constructor(
    message: string,
    readonly verificationUrl?: string | undefined,
  ) {
    super(message, 403);
    this.name = "AntigravityEligibilityError";
  }
}

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function reasonCodeValue(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return stringValue(value);
}

function tierFromRecord(value: unknown): AntigravityIneligibleTier | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const tierId = stringValue(record.tierId);
  const tierName = stringValue(record.tierName);
  const reasonCode = reasonCodeValue(record.reasonCode);
  const reasonMessage = stringValue(record.reasonMessage);
  const validationErrorMessage = stringValue(record.validationErrorMessage);
  const validationUrlLinkText = stringValue(record.validationUrlLinkText);
  const validationUrl = stringValue(record.validationUrl);
  const validationLearnMoreLinkText = stringValue(record.validationLearnMoreLinkText);
  const validationLearnMoreUrl = stringValue(record.validationLearnMoreUrl);
  const tier: AntigravityIneligibleTier = {
    ...(tierId ? { tierId } : {}),
    ...(tierName ? { tierName } : {}),
    ...(reasonCode ? { reasonCode } : {}),
    ...(reasonMessage ? { reasonMessage } : {}),
    ...(validationErrorMessage ? { validationErrorMessage } : {}),
    ...(validationUrlLinkText ? { validationUrlLinkText } : {}),
    ...(validationUrl ? { validationUrl } : {}),
    ...(validationLearnMoreLinkText ? { validationLearnMoreLinkText } : {}),
    ...(validationLearnMoreUrl ? { validationLearnMoreUrl } : {}),
  };
  return Object.keys(tier).length > 0 ? tier : undefined;
}

function allowedTierIds(payload: JsonRecord): string[] {
  const raw = payload.allowedTiers;
  if (!Array.isArray(raw)) return [];
  const ids: string[] = [];
  for (const entry of raw) {
    const id = stringValue(asRecord(entry)?.id);
    if (id) ids.push(id);
  }
  return ids;
}

function ineligibleTiers(payload: JsonRecord): AntigravityIneligibleTier[] {
  const raw = payload.ineligibleTiers;
  if (!Array.isArray(raw)) return [];
  const tiers: AntigravityIneligibleTier[] = [];
  for (const entry of raw) {
    const tier = tierFromRecord(entry);
    if (tier) tiers.push(tier);
  }
  return tiers;
}

function validationMessage(tier: AntigravityIneligibleTier): string | undefined {
  const parts = [
    tier.validationErrorMessage,
    tier.validationUrlLinkText,
    tier.validationLearnMoreLinkText,
  ].filter((part): part is string => Boolean(part));
  return parts.length > 0 ? parts.join("") : undefined;
}

function tierMessage(tier: AntigravityIneligibleTier): string | undefined {
  if (tier.reasonMessage) return tier.reasonMessage;
  const composed = validationMessage(tier);
  if (composed) return composed;
  return tier.validationUrl || tier.validationLearnMoreUrl
    ? "Verification required. Please complete verification in your browser to continue."
    : undefined;
}

function withVerificationLink(message: string, url: string | undefined): string {
  if (!url || message.includes(url)) return message;
  return `${message}\nVerify account: ${url}`;
}

function selectIneligibleTier(
  tiers: readonly AntigravityIneligibleTier[],
): AntigravityIneligibleTier | undefined {
  return (
    tiers.find((tier) => tier.tierId === "free-tier") ??
    tiers.find((tier) => tier.reasonMessage || tier.validationUrl)
  );
}

export interface AntigravityEligibility {
  readonly message: string;
  readonly verificationUrl?: string | undefined;
}

function eligibilityForTier(tier: AntigravityIneligibleTier): AntigravityEligibility | undefined {
  const message = tierMessage(tier);
  if (!message) return undefined;
  const verificationUrl = tier.validationUrl ?? tier.validationLearnMoreUrl;
  return {
    message: withVerificationLink(message, verificationUrl),
    ...(verificationUrl ? { verificationUrl } : {}),
  };
}

export function antigravityEligibility(payload: unknown): AntigravityEligibility | undefined {
  const record = asRecord(payload);
  if (!record) return undefined;
  if (allowedTierIds(record).includes("free-tier")) return undefined;
  const tier = selectIneligibleTier(ineligibleTiers(record));
  return tier ? eligibilityForTier(tier) : undefined;
}

export function antigravityEligibilityMessage(payload: unknown): string | undefined {
  return antigravityEligibility(payload)?.message;
}
