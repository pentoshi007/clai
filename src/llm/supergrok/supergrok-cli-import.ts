import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { asRecord } from "../catalog-facts.js";
import { credentialFromTokens, textValue, type SupergrokCredential } from "./supergrok-credential.js";

const XAI_SESSION_SCOPE = "https://auth.x.ai::";

function grokCliAuthPath(): string {
  return join(process.env.GROK_HOME?.trim() || join(homedir(), ".grok"), "auth.json");
}

function sessionCredential(value: unknown): SupergrokCredential | undefined {
  const session = asRecord(value);
  const accessToken = textValue(session?.key);
  if (!session || !accessToken) return undefined;
  const expiresAt = Date.parse(textValue(session.expires_at) ?? "");
  return credentialFromTokens(
    { accessToken, refreshToken: textValue(session.refresh_token), expiresAt: Number.isFinite(expiresAt) ? expiresAt : undefined },
    {
      accountId: textValue(session.user_id),
      email: textValue(session.email),
      principalType: textValue(session.principal_type),
      principalId: textValue(session.principal_id),
    },
  );
}

export async function readGrokCliCredential(): Promise<SupergrokCredential | undefined> {
  try {
    const sessions = asRecord(JSON.parse(await readFile(grokCliAuthPath(), "utf8"))) ?? {};
    const scope = Object.keys(sessions).find((key) => key.startsWith(XAI_SESSION_SCOPE));
    return scope ? sessionCredential(sessions[scope]) : undefined;
  } catch {
    return undefined;
  }
}
