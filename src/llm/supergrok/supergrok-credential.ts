import { registerKnownSecret } from "../../security/known-secrets.js";
import type { ProviderKeyMetadata } from "../../store/keys.js";
import { asRecord } from "../catalog-facts.js";
import { ProviderError } from "../http.js";

const KEY_PREFIX = "supergrok:";

export const SUPERGROK_SIGN_IN_HINT = "Run `clai auth supergrok` or use /set supergrok to sign in.";

export interface SupergrokCredential {
  readonly accessToken: string;
  readonly refreshToken?: string | undefined;
  readonly expiresAt?: number | undefined;
  readonly accountId?: string | undefined;
  readonly email?: string | undefined;
  readonly principalType?: string | undefined;
  readonly principalId?: string | undefined;
}

export interface SupergrokTokens {
  readonly accessToken: string;
  readonly refreshToken?: string | undefined;
  readonly expiresAt?: number | undefined;
  readonly idToken?: string | undefined;
}

export function textValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function jwtClaims(token: string | undefined): Record<string, unknown> | undefined {
  const parts = token?.split(".");
  if (parts?.length !== 3 || !parts[1]) return undefined;
  try {
    return asRecord(JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")));
  } catch {
    return undefined;
  }
}

export function credentialFromTokens(tokens: SupergrokTokens, previous?: Partial<SupergrokCredential>): SupergrokCredential {
  const access = jwtClaims(tokens.accessToken);
  const identity = jwtClaims(tokens.idToken);
  const expirySeconds = Number(access?.exp);
  const principalId = textValue(access?.principal_id) ?? textValue(access?.principalId) ?? previous?.principalId;
  return {
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken ?? previous?.refreshToken,
    expiresAt: tokens.expiresAt ?? (expirySeconds > 0 ? expirySeconds * 1000 : undefined),
    accountId: principalId ?? previous?.accountId ?? textValue(access?.sub) ?? textValue(identity?.sub),
    email: textValue(identity?.email) ?? textValue(access?.email) ?? previous?.email,
    principalType: textValue(access?.principal_type) ?? textValue(access?.principalType) ?? previous?.principalType,
    principalId,
  };
}

export function encodeSupergrokCredential(credential: SupergrokCredential): string {
  return `${KEY_PREFIX}${Buffer.from(JSON.stringify(credential), "utf8").toString("base64url")}`;
}

function decodeStoredCredential(value: string): SupergrokCredential | undefined {
  try {
    const row = asRecord(JSON.parse(Buffer.from(value.slice(KEY_PREFIX.length), "base64url").toString("utf8")));
    const accessToken = textValue(row?.accessToken);
    if (!row || !accessToken) return undefined;
    return {
      accessToken,
      refreshToken: textValue(row.refreshToken),
      expiresAt: typeof row.expiresAt === "number" ? row.expiresAt : undefined,
      accountId: textValue(row.accountId),
      email: textValue(row.email),
      principalType: textValue(row.principalType),
      principalId: textValue(row.principalId),
    };
  } catch {
    return undefined;
  }
}

export function decodeSupergrokCredential(raw: string | undefined): SupergrokCredential | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  if (value.startsWith(KEY_PREFIX)) return decodeStoredCredential(value);
  return jwtClaims(value) ? credentialFromTokens({ accessToken: value }) : undefined;
}

export function parseSupergrokCredential(raw: string | undefined): SupergrokCredential {
  const credential = decodeSupergrokCredential(raw);
  if (!credential) {
    const problem = raw?.trim() ? "The stored Grok subscription credential is invalid." : "Grok subscription sign-in required.";
    throw new ProviderError(`${problem} ${SUPERGROK_SIGN_IN_HINT}`, 401);
  }
  registerKnownSecret(credential.accessToken);
  if (credential.refreshToken) registerKnownSecret(credential.refreshToken);
  return credential;
}

export function supergrokCredentialMetadata({ refreshToken, expiresAt }: SupergrokCredential): ProviderKeyMetadata {
  return { refreshToken, expiresAt, authMethod: "oauth" };
}

export function supergrokAccountName({ email, accountId }: SupergrokCredential): string {
  return email ?? (accountId ? `account ${accountId.slice(0, 8)}` : "account");
}

export function supergrokAccountLabel(value: string): string {
  const credential = decodeSupergrokCredential(value);
  return credential ? supergrokAccountName(credential) : "invalid credential";
}
