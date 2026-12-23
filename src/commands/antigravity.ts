import chalk from "chalk";
import { askChoice, askLine } from "../noninteractive/readline-prompts.js";
import { assertProvider, maskSecret } from "../llm/provider.js";
import { pingProvider } from "../llm/router.js";
import { getFallbackKeysPath, getProviderKeys } from "../store/keys.js";
import { ANTIGRAVITY_DISPLAY_NAME } from "../llm/provider-identity.js";
import {
  importFreshAntigravityCliCredential,
  storeAntigravityCredential,
} from "../llm/antigravity/antigravity-auth.js";
import { AntigravityEligibilityError } from "../llm/antigravity/antigravity-eligibility.js";
import {
  ANTIGRAVITY_DEFAULT_AUTH_METHOD,
  AntigravityAuthError,
  type AntigravityCliToken,
  type AntigravityOAuthTokens,
} from "../llm/antigravity/antigravity-oauth.js";
import {
  canOpenAntigravityBrowser,
  exchangeAntigravityLoginCode,
  startAntigravityBrowserLogin,
  startAntigravityManualLogin,
} from "../llm/antigravity/antigravity-login.js";
import { openSystemBrowser } from "../mcp/auth/loopback.js";

export interface AntigravityAuthOptions {
  import?: boolean | undefined;
  browser?: boolean | undefined;
  headless?: boolean | undefined;
}

type AntigravityAuthMethod = "import" | "browser" | "manual";

function toCliToken(tokens: AntigravityOAuthTokens): AntigravityCliToken {
  return {
    accessToken: tokens.accessToken,
    ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
    ...(tokens.expiresAt !== undefined ? { expiresAt: tokens.expiresAt } : {}),
    ...(tokens.email ? { email: tokens.email } : {}),
    authMethod: tokens.authMethod ?? ANTIGRAVITY_DEFAULT_AUTH_METHOD,
  };
}

async function pickAntigravityAuthMethod(
  options: AntigravityAuthOptions,
): Promise<AntigravityAuthMethod | undefined> {
  if (options.import) return "import";
  if (options.browser && options.headless) {
    throw new Error("Choose either --browser or --headless, not both.");
  }
  if (options.headless) return "manual";
  if (options.browser) return "browser";
  if (!process.stdin.isTTY) return "manual";
  const browserAvailable = canOpenAntigravityBrowser();
  const browserOption = {
    name: "Sign in with Google (browser)",
    value: "browser" as const,
  };
  const manualOption = {
    name: "Sign in with Google (headless / paste code)",
    value: "manual" as const,
  };
  return askChoice<AntigravityAuthMethod>("How do you want to sign in to Antigravity?", [
    { name: "Import your existing Antigravity CLI (agy) sign-in", value: "import" },
    ...(browserAvailable ? [browserOption, manualOption] : [manualOption, browserOption]),
  ]);
}

async function manualAntigravityLogin(): Promise<AntigravityCliToken | undefined> {
  const pending = startAntigravityManualLogin();
  console.log("Open this URL in a browser to sign in with Google:\n");
  console.log(`  ${pending.url}\n`);
  const input = await askLine(
    "Paste the authorization code (or full callback URL) and press Enter:",
  );
  if (!input?.trim()) {
    console.log("cancelled");
    return undefined;
  }
  const tokens = await exchangeAntigravityLoginCode({
    input,
    codeVerifier: pending.codeVerifier,
    redirectUri: pending.redirectUri,
  });
  return toCliToken(tokens);
}

async function browserAntigravityLogin(): Promise<AntigravityCliToken> {
  const tokens = await startAntigravityBrowserLogin({
    onAuthorizationUrl: (url) => {
      console.log("Opening your browser to sign in with Google...");
      console.log("If the browser doesn't open automatically, visit:\n");
      console.log(`  ${url}\n`);
      console.log("Waiting for sign-in to complete...");
    },
    openBrowser: (url) =>
      openSystemBrowser(url).catch((error) => {
        console.warn(
          chalk.yellow(
            `Could not open a browser (${error instanceof Error ? error.message : String(error)}); open the link above manually.`,
          ),
        );
      }),
  });
  return toCliToken(tokens);
}

export async function resolveAntigravityCredentialInteractive(
  options: AntigravityAuthOptions = {},
): Promise<AntigravityCliToken | undefined> {
  const method = await pickAntigravityAuthMethod(options);
  if (!method) return undefined;
  if (method === "import") {
    process.stderr.write("Looking for an existing Antigravity CLI (agy) sign-in…\n");
    return importFreshAntigravityCliCredential();
  }
  if (method === "browser") return browserAntigravityLogin();
  return manualAntigravityLogin();
}

export async function authAntigravity(
  providerValue: string,
  options: AntigravityAuthOptions = {},
): Promise<void> {
  const provider = assertProvider(providerValue);
  if (provider !== "antigravity") {
    throw new Error(
      `Antigravity OAuth sign-in is only supported for the antigravity provider (got "${provider}"). Use \`clai set ${provider} <key>\` instead.`,
    );
  }
  let credential: AntigravityCliToken | undefined;
  try {
    credential = await resolveAntigravityCredentialInteractive(options);
  } catch (error) {
    process.exitCode = 5;
    throw error;
  }
  if (!credential) {
    process.exitCode = 5;
    throw new AntigravityAuthError("Antigravity authentication failed or was cancelled.");
  }
  try {
    await pingProvider("antigravity", credential.accessToken, credential.authMethod);
  } catch (error) {
    process.exitCode = 4;
    if (error instanceof AntigravityEligibilityError) {
      throw new AntigravityAuthError(error.message);
    }
    throw new AntigravityAuthError(
      `${ANTIGRAVITY_DISPLAY_NAME} sign-in could not be verified: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const storage = await storeAntigravityCredential(credential);
  if (storage === "fallback") {
    process.exitCode = 3;
    console.warn(
      chalk.yellow(
        `Warning: OS keychain unavailable; stored in ${getFallbackKeysPath()} with restricted permissions.`,
      ),
    );
  }
  const multi = await getProviderKeys("antigravity");
  const account = credential.email ? ` (${credential.email})` : "";
  const origin = options.import ? " imported from agy" : "";
  console.log(
    `authenticated ${ANTIGRAVITY_DISPLAY_NAME}${account}${origin} ${maskSecret(credential.accessToken)} · ${multi.keys.length} key${multi.keys.length === 1 ? "" : "s"} total`,
  );
}
