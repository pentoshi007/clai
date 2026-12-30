import { randomUUID } from "node:crypto";
import { release } from "node:os";

export const KIRO_CLI_VERSION = "3.14.0";
export const KIRO_KAS_VERSION = "0.66.182";
export const KIRO_CLI_ORIGIN = "KIRO_CLI";
export const KIRO_CLI_APP_TAG = "app/AmazonQ-For-CLI";
export const KIRO_AGENT_MODE = "default-v2";
export const KIRO_MODE_IDENTIFIER = "default-v2";

const KIRO_JS_SDK = "aws-sdk-js/1.0.0";
const KIRO_NODE_RUNTIME = "lang/js md/nodejs#22.23.4";
const KIRO_RUST_SDK = "aws-sdk-rust/1.6.0 ua/2.1";
const KIRO_SOCIAL_AUTH_USER_AGENT = "Kiro-CLI";

export type KiroClientSurface = "kiro-cli" | "kiro-cli-non-interactive";

function kiroOsName(platform: string): string {
  if (platform === "darwin") return "macos";
  return platform === "win32" ? "windows" : platform;
}

export function kiroCliUserAgent(
  surface: KiroClientSurface = "kiro-cli",
  platform: string = process.platform,
  separator = " ",
): string {
  const product = [
    `KiroCLI/${KIRO_CLI_VERSION}`,
    `KAS/${KIRO_KAS_VERSION}`,
    `os/${kiroOsName(platform)}`,
    `md/appVersion-${KIRO_CLI_VERSION}`,
    KIRO_CLI_APP_TAG,
  ].join(separator);
  return `${product} acp-client/${surface}`;
}

export interface KiroBearer {
  accessToken: string;
  tokenType?: string | undefined;
}

function kiroBearerHeaders(bearer: KiroBearer): Record<string, string> {
  return {
    Authorization: `Bearer ${bearer.accessToken}`,
    ...(bearer.tokenType ? { TokenType: bearer.tokenType } : {}),
  };
}

function kiroSdkHeaders(input: {
  target: string;
  api: "kiroruntime" | "kirocontrolplanebearer";
  metrics: string;
  maxAttempts: number;
  client?: string | undefined;
}): Record<string, string> {
  const client = input.client ?? kiroCliUserAgent();
  return {
    "Content-Type": "application/x-amz-json-1.0",
    "X-Amz-Target": input.target,
    "User-Agent":
      `${KIRO_JS_SDK} ua/2.1 os/${process.platform}#${release()} ${KIRO_NODE_RUNTIME} ` +
      `api/${input.api}#1.0.0 m/${input.metrics} ${client}`,
    "X-Amz-User-Agent": `${KIRO_JS_SDK} ${client}`,
    "Amz-Sdk-Invocation-Id": randomUUID(),
    "Amz-Sdk-Request": `attempt=1; max=${input.maxAttempts}`,
    "Accept-Encoding": "identity",
    "x-amzn-codewhisperer-optout": "true",
  };
}

export function kiroRuntimeHeaders(bearer: KiroBearer): Record<string, string> {
  return {
    ...kiroSdkHeaders({
      target: "KiroRuntimeService.GenerateAssistantResponse",
      api: "kiroruntime",
      metrics: "N",
      maxAttempts: 3,
    }),
    "x-amzn-kiro-client-attribution": "kiro-cli",
    "x-amzn-kiro-mode-identifier": KIRO_MODE_IDENTIFIER,
    "x-amzn-kiro-fallback": "0;max=0",
    "x-amzn-kiro-attempt": "1;max=3",
    ...kiroBearerHeaders(bearer),
  };
}

export function kiroControlPlaneHeaders(
  operation: string,
  bearer: KiroBearer,
  maxAttempts: number,
): Record<string, string> {
  return {
    ...kiroSdkHeaders({
      target: `KiroControlPlaneBearerService.${operation}`,
      api: "kirocontrolplanebearer",
      metrics: "N,E",
      maxAttempts,
    }),
    ...kiroBearerHeaders(bearer),
  };
}

export function kiroFeatureConfigHeaders(bearer: KiroBearer): Record<string, string> {
  return {
    ...kiroSdkHeaders({
      target: "KiroRuntimeService.GetFeatureConfiguration",
      api: "kiroruntime",
      metrics: "N,E",
      maxAttempts: 1,
      client: kiroCliUserAgent("kiro-cli", process.platform, "-"),
    }),
    ...kiroBearerHeaders(bearer),
  };
}

export function kiroSocialAuthHeaders(): Record<string, string> {
  return {
    "Content-Type": "application/json",
    Accept: "*/*",
    "Accept-Encoding": "gzip",
    "User-Agent": KIRO_SOCIAL_AUTH_USER_AGENT,
  };
}

export function kiroOidcHeaders(): Record<string, string> {
  return {
    "Content-Type": "application/json",
    "Accept-Encoding": "identity",
    "User-Agent":
      `${KIRO_RUST_SDK} api/ssooidc/1.100.0 os/${kiroOsName(process.platform)} lang/rust/1.94.1 ` +
      `md/appVersion-${KIRO_CLI_VERSION} ${KIRO_CLI_APP_TAG}`,
  };
}

export interface KiroRuntimeHeaderInput {
  accessToken: string;
  profileArn?: string | undefined;
  origin?: string | undefined;
  tokenType?: string | undefined;
  userAgent?: string | undefined;
  contentCollectionEnabled?: boolean | undefined;
  awsTarget?: boolean | undefined;
}

export function kiroCreateResponseHeaders(
  input: KiroRuntimeHeaderInput,
): Record<string, string> {
  return {
    "Content-Type": "application/json",
    "Accept-Encoding": "identity",
    Authorization: `Bearer ${input.accessToken}`,
    "x-amzn-kiro-origin": input.origin ?? KIRO_CLI_ORIGIN,
    "x-amzn-codewhisperer-optout": input.contentCollectionEnabled ? "false" : "true",
    "x-amzn-kiro-attempt": "1;max=3",
    "x-amzn-kiro-fallback": "0;max=0",
    ...(input.profileArn ? { "x-amzn-kiro-profile": input.profileArn } : {}),
    ...(input.tokenType ? { TokenType: input.tokenType } : {}),
    ...(input.userAgent ? { "User-Agent": input.userAgent } : {}),
  };
}

export function kiroLegacyHeaders(input: KiroRuntimeHeaderInput): Record<string, string> {
  const userAgent = input.userAgent ?? kiroCliUserAgent();
  return {
    "Content-Type": input.awsTarget === false
      ? "application/json"
      : "application/x-amz-json-1.0",
    "Accept-Encoding": "identity",
    Accept: "application/vnd.amazon.eventstream",
    "Amz-Sdk-Request": "attempt=1; max=3",
    "Amz-Sdk-Invocation-Id": randomUUID(),
    "User-Agent": userAgent,
    "X-Amz-User-Agent": userAgent,
    "x-amzn-kiro-origin": input.origin ?? KIRO_CLI_ORIGIN,
    "x-amzn-kiro-mode-identifier": KIRO_MODE_IDENTIFIER,
    "x-amzn-codewhisperer-optout": input.contentCollectionEnabled ? "false" : "true",
    ...(input.awsTarget === false
      ? {}
      : { "X-Amz-Target": "AmazonCodeWhispererStreamingService.GenerateAssistantResponse" }),
    ...(input.profileArn ? { "x-amzn-kiro-profile": input.profileArn } : {}),
    ...(input.tokenType ? { TokenType: input.tokenType } : {}),
    Authorization: `Bearer ${input.accessToken}`,
  };
}
