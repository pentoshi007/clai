import { createHash } from "node:crypto";
import { kiroFeatureConfigHeaders, KIRO_CLI_ORIGIN, KIRO_CLI_VERSION } from "./kiro-identity.js";

const FEATURE_KEY_SALT = "kiro-feature-config-key-salt-3e9b1d7a";
const FEATURE_TIMEOUT_MS = 5_000;

export interface KiroFeatureFlags {
  readonly createResponse: boolean;
  readonly createResponseAuxiliary: boolean;
  readonly systemField: boolean;
}

export const NO_KIRO_FEATURES: KiroFeatureFlags = {
  createResponse: false,
  createResponseAuxiliary: false,
  systemField: false,
};

export function kiroFeatureKey(flag: string): string {
  return createHash("sha256").update(FEATURE_KEY_SALT + flag).digest("hex");
}

function parseKiroFeatureFlags(configuration: Record<string, unknown>): KiroFeatureFlags {
  const value = (flag: string) => configuration[kiroFeatureKey(flag)];
  const createResponse = value("create_response_api") === "create_response";
  return {
    createResponse,
    createResponseAuxiliary:
      createResponse && value("create_response_api_auxiliary") === "create_response",
    systemField: Boolean(value("system_field_injection")),
  };
}

export async function fetchKiroFeatureFlags(input: {
  region: string;
  accessToken: string;
  tokenType?: string | undefined;
  profileArn?: string | undefined;
  signal?: AbortSignal | undefined;
}): Promise<KiroFeatureFlags | undefined> {
  const timeout = AbortSignal.timeout(FEATURE_TIMEOUT_MS);
  try {
    const response = await fetch(`https://runtime.${input.region}.kiro.dev/`, {
      method: "POST",
      headers: kiroFeatureConfigHeaders(input),
      body: JSON.stringify({
        origin: KIRO_CLI_ORIGIN,
        version: KIRO_CLI_VERSION,
        ...(input.profileArn ? { profileArn: input.profileArn } : {}),
      }),
      signal: input.signal ? AbortSignal.any([input.signal, timeout]) : timeout,
    });
    if (!response.ok) return NO_KIRO_FEATURES;
    const json = await response.json() as { configuration?: Record<string, unknown> } | null;
    return parseKiroFeatureFlags(json?.configuration ?? {});
  } catch {
    return undefined;
  }
}
