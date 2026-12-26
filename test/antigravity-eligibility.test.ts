import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  antigravityProvider,
  resetAntigravityAccountCache,
} from "../src/llm/antigravity/antigravity.js";
import {
  AntigravityEligibilityError,
  antigravityEligibility,
  antigravityEligibilityMessage,
} from "../src/llm/antigravity/antigravity-eligibility.js";
import { formatProviderFailureForUser, streamWithProvider } from "../src/llm/router.js";
import { isAntigravityAuthFailure } from "../src/llm/antigravity/antigravity-auth.js";
import { resetAntigravityRequestIdentities } from "../src/llm/antigravity/antigravity-wire.js";
import { resetAntigravityModelCatalog } from "../src/llm/antigravity/antigravity-models.js";
import { invalidateModelLists } from "../src/llm/model-list-cache.js";
import { authAntigravity } from "../src/commands/antigravity.js";
import { getProviderKeys, unsetProviderSecret } from "../src/store/keys.js";
import {
  antigravityAuth as auth,
  antigravityRequest as request,
  jsonResponse,
} from "./helpers/antigravity-fixtures.js";

const oauth = vi.hoisted(() => ({
  readAntigravityCliToken: vi.fn(async () => ({
    accessToken: "ya29.eligibility-import-token-01",
    refreshToken: "refresh-eligibility",
    expiresAt: Date.now() + 3_600_000,
    authMethod: "consumer",
  })),
}));

vi.mock("../src/llm/antigravity/antigravity-oauth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/llm/antigravity/antigravity-oauth.js")>()),
  readAntigravityCliToken: oauth.readAntigravityCliToken,
}));

const VERIFICATION_URL =
  "https://accounts.google.com/v3/signin/continue?plt=abc&continue=https://developers.google.com/gemini-code-assist/auth/auth_success_gemini&authuser";
const VERIFICATION_MESSAGE =
  "Account verification is required for your personal Antigravity plan. Verify your account to continue." +
  "Alternatively, select another available plan, or try signing in with a different personal Google account. " +
  `(${VERIFICATION_URL})`;

const INELIGIBLE_ACCOUNT = {
  allowedTiers: [
    {
      id: "standard-tier",
      name: "Antigravity",
      userDefinedCloudaicompanionProject: true,
      isDefault: true,
    },
  ],
  ineligibleTiers: [
    {
      reasonCode: "VALIDATION_REQUIRED",
      reasonMessage: VERIFICATION_MESSAGE,
      tierId: "free-tier",
      tierName: "Antigravity",
      validationErrorMessage:
        "Account verification is required for your personal Antigravity plan.",
      validationUrlLinkText: "Verify your account to continue.",
      validationUrl: VERIFICATION_URL,
      validationLearnMoreLinkText:
        "Alternatively, select another available plan, or try signing in with a different personal Google account.",
    },
  ],
};

function stubEligibilityFetch(account: unknown = INELIGIBLE_ACCOUNT): string[] {
  const urls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      urls.push(url);
      if (url.endsWith("/v1internal:loadCodeAssist")) return jsonResponse(account);
      if (url.endsWith("/v1internal:fetchAvailableModels")) return jsonResponse({ models: {} });
      return jsonResponse({ response: { candidates: [] } });
    }),
  );
  return urls;
}

beforeEach(() => {
  resetAntigravityRequestIdentities();
  resetAntigravityModelCatalog();
  resetAntigravityAccountCache();
  invalidateModelLists("antigravity");
  oauth.readAntigravityCliToken.mockClear();
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await unsetProviderSecret("antigravity");
  process.exitCode = undefined;
});

describe("antigravity eligibility message", () => {
  it("keeps a server reason message that already carries the verification link", () => {
    expect(antigravityEligibilityMessage(INELIGIBLE_ACCOUNT)).toBe(VERIFICATION_MESSAGE);
  });

  it("composes the validation message and link when reasonMessage is absent", () => {
    const tier = INELIGIBLE_ACCOUNT.ineligibleTiers[0]!;
    const message = antigravityEligibilityMessage({
      ineligibleTiers: [{ ...tier, reasonMessage: "" }],
    });
    expect(message).toBe(
      "Account verification is required for your personal Antigravity plan." +
        "Verify your account to continue." +
        "Alternatively, select another available plan, or try signing in with a different personal Google account." +
        `\nVerify account: ${VERIFICATION_URL}`,
    );
  });

  it("falls back to a verification notice when only the URL is present", () => {
    expect(
      antigravityEligibilityMessage({
        ineligibleTiers: [{ tierId: "free-tier", validationUrl: VERIFICATION_URL }],
      }),
    ).toBe(
      `Verification required. Please complete verification in your browser to continue.\nVerify account: ${VERIFICATION_URL}`,
    );
  });

  it("ignores ineligible tiers when free-tier is allowed", () => {
    expect(
      antigravityEligibilityMessage({
        ...INELIGIBLE_ACCOUNT,
        allowedTiers: [{ id: "free-tier", name: "Antigravity" }],
      }),
    ).toBeUndefined();
  });

  it("returns undefined without ineligible tiers", () => {
    expect(antigravityEligibilityMessage({ allowedTiers: [{ id: "standard-tier" }] })).toBeUndefined();
    expect(antigravityEligibilityMessage(undefined)).toBeUndefined();
  });

  it("is not treated as an authentication failure that triggers a token refresh", () => {
    expect(isAntigravityAuthFailure(new AntigravityEligibilityError(VERIFICATION_MESSAGE))).toBe(false);
  });

  it("exposes the verification URL alongside the message", () => {
    expect(antigravityEligibility(INELIGIBLE_ACCOUNT)).toEqual({
      message: VERIFICATION_MESSAGE,
      verificationUrl: VERIFICATION_URL,
    });
  });
});

describe("antigravity verification error messaging", () => {
  it("formats the eligibility error as a friendly verification notice with the link", () => {
    const message = formatProviderFailureForUser(
      new AntigravityEligibilityError(VERIFICATION_MESSAGE, VERIFICATION_URL),
    );
    expect(message).toBe(
      `Antigravity account verification required. Verify your account: ${VERIFICATION_URL}`,
    );
    expect(message).not.toMatch(/Authentication\/authorization failed|API key|Exact provider error/);
  });

  it("extracts the verification link from the message when no URL is attached", () => {
    const message = formatProviderFailureForUser(
      new AntigravityEligibilityError(VERIFICATION_MESSAGE),
    );
    expect(message).toBe(
      `Antigravity account verification required. Verify your account: ${VERIFICATION_URL}`,
    );
    expect(message).not.toMatch(/Authentication\/authorization failed|API key/);
  });

  it("streams the friendly verification notice without the aggregate failure wrapper", async () => {
    vi.stubEnv("ANTIGRAVITY_API_KEY", "ya29.antigravity-eligibility-token-5");
    stubEligibilityFetch();
    await expect(
      streamWithProvider(
        {
          provider: "antigravity",
          model: "gemini-4-carbon",
          messages: [{ role: "user", content: "hi" }],
        },
        () => undefined,
      ),
    ).rejects.toThrow(
      `Antigravity account verification required. Verify your account: ${VERIFICATION_URL}`,
    );
  });
});

describe("antigravity provider eligibility", () => {
  it("rejects ping with the verification message and link", async () => {
    stubEligibilityFetch();
    const error = await antigravityProvider
      .ping(auth("ya29.antigravity-eligibility-token-1"))
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AntigravityEligibilityError);
    expect((error as Error).message).toBe(VERIFICATION_MESSAGE);
    expect((error as AntigravityEligibilityError).status).toBe(403);
  });

  it("rejects complete with the verification message instead of the generic project error", async () => {
    vi.stubEnv("ANTIGRAVITY_PROJECT", "");
    vi.stubEnv("GOOGLE_CLOUD_PROJECT", "");
    const urls = stubEligibilityFetch();
    await expect(
      antigravityProvider.complete(
        request({ model: "gemini-4-carbon" }),
        auth("ya29.antigravity-eligibility-token-2"),
      ),
    ).rejects.toThrow(VERIFICATION_MESSAGE);
    expect(urls.filter((url) => url.endsWith("/v1internal:generateContent"))).toHaveLength(0);
  });

  it("rejects listModels with the verification message", async () => {
    stubEligibilityFetch();
    await expect(
      antigravityProvider.listModels(auth("ya29.antigravity-eligibility-token-3")),
    ).rejects.toThrow(VERIFICATION_MESSAGE);
  });

  it("does not block accounts when free-tier is an allowed tier", async () => {
    stubEligibilityFetch({
      ...INELIGIBLE_ACCOUNT,
      allowedTiers: [{ id: "free-tier", name: "Antigravity" }],
    });
    const token = "ya29.antigravity-eligibility-token-4";
    await expect(antigravityProvider.ping(auth(token))).resolves.toBeUndefined();
    await expect(antigravityProvider.listModels(auth(token))).resolves.toEqual([
      "gemini-helium",
      "gemini-4-hydrogen",
    ]);
  });

  it("surfaces the verification message when importing an ineligible agy sign-in", async () => {
    stubEligibilityFetch();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(authAntigravity("antigravity", { import: true })).rejects.toThrow(
      VERIFICATION_MESSAGE,
    );
    expect((await getProviderKeys("antigravity")).keys).toHaveLength(0);
    expect(log.mock.calls.map(([line]) => String(line)).join("\n")).not.toContain("authenticated");
    log.mockRestore();
  });
});
