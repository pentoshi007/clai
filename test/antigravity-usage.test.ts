import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  antigravityProvider,
  resetAntigravityAccountCache,
} from "../src/llm/antigravity/antigravity.js";
import { resetAntigravityRequestIdentities } from "../src/llm/antigravity/antigravity-wire.js";
import {
  antigravityBalanceFromQuota,
  fetchAntigravityUsage,
  resetAntigravityUsageCache,
} from "../src/llm/antigravity/antigravity-usage.js";
import { resetAntigravityModelCatalog } from "../src/llm/antigravity/antigravity-models.js";
import { invalidateModelLists } from "../src/llm/model-list-cache.js";
import {
  getProviderBalanceSnapshot,
  resetProviderBalancesForTesting,
} from "../src/llm/provider-balance.js";
import {
  formatProviderBalanceSection,
  handleUsage,
} from "../src/ui-core/commands/session-commands.js";
import { appendProviderKey, unsetProviderSecret } from "../src/store/keys.js";
import {
  antigravityAuth as auth,
  jsonResponse,
  LOADED_ACCOUNT as loadedAccount,
  OAUTH_USERINFO as oauthUserInfo,
  parseSentBody as parseBody,
  USER_INFO_RPC as userInfoRpc,
} from "./helpers/antigravity-fixtures.js";

const OAUTH_USERINFO_URL = "https://www.googleapis.com/oauth2/v2/userinfo";
const LOAD_CODE_ASSIST_URL =
  "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist";
const FETCH_USER_INFO_URL =
  "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchUserInfo";
const RETRIEVE_QUOTA_URL =
  "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary";

beforeEach(() => {
  resetAntigravityRequestIdentities();
  resetAntigravityModelCatalog();
  resetAntigravityAccountCache();
  resetAntigravityUsageCache();
  resetProviderBalancesForTesting();
  invalidateModelLists("antigravity");
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetAntigravityAccountCache();
  resetAntigravityUsageCache();
  resetProviderBalancesForTesting();
  await unsetProviderSecret("antigravity");
});

function usageFetch(options: {
  readonly calls?: Array<{ url: string; method: string; headers: Record<string, string>; body: unknown }>;
  readonly userinfo?: () => Response;
  readonly fetchUserInfo?: () => Response;
  readonly account?: () => Response;
} = {}): typeof fetch {
  return vi.fn(async (url: string, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    options.calls?.push({
      url,
      method: init?.method ?? "GET",
      headers,
      body: init?.body ? parseBody(init) : undefined,
    });
    if (url === OAUTH_USERINFO_URL) {
      return options.userinfo ? options.userinfo() : jsonResponse(oauthUserInfo);
    }
    if (url === LOAD_CODE_ASSIST_URL) {
      return options.account ? options.account() : jsonResponse(loadedAccount);
    }
    if (url === FETCH_USER_INFO_URL) {
      return options.fetchUserInfo ? options.fetchUserInfo() : jsonResponse(userInfoRpc);
    }
    return jsonResponse(quota);
  }) as unknown as typeof fetch;
}

describe("antigravity account and models", () => {
  it("pings loadCodeAssist and lists live models with caching", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url, body: parseBody(init) });
        if (url.endsWith("/v1internal:loadCodeAssist")) return jsonResponse(loadedAccount);
        return jsonResponse({
          models: {
            "gemini-helium-high": {
              displayName: "Gemini Helium (High)",
              supportsImages: true,
              supportsThinking: true,
              maxTokens: 1_048_576,
              maxOutputTokens: 262_144,
              model: "MODEL_PLACEHOLDER_M556",
            },
            "gemini-helium-low": {
              displayName: "Gemini Helium (Low)",
              supportsImages: true,
              supportsThinking: true,
              maxTokens: 1_048_576,
              maxOutputTokens: 262_144,
              model: "MODEL_PLACEHOLDER_M558",
            },
            "gemini-4-carbon-disabled": {
              displayName: "Gemini Carbon",
              disabled: true,
            },
          },
          agentModelSorts: [
            {
              displayName: "Recommended",
              groups: [
                {
                  modelIds: [
                    "gemini-helium-high",
                    "gemini-helium-low",
                    "gemini-4-carbon-disabled",
                  ],
                },
              ],
            },
          ],
        });
      }),
    );

    const token = "ya29.antigravity-test-token-000010";
    await antigravityProvider.ping(auth(token));
    const models = await antigravityProvider.listModels(auth(token));
    expect(models).toEqual(["gemini-helium"]);
    expect(await antigravityProvider.listModels(auth(token))).toEqual(models);
    expect(calls.map((call) => call.url)).toEqual([
      LOAD_CODE_ASSIST_URL,
      "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels",
    ]);
    expect(calls[0]!.body).toEqual({ metadata: { ideType: "ANTIGRAVITY" } });
    expect(calls[1]!.body).toEqual({ project: "proj-live" });
  });

  it("rejects a ping when loadCodeAssist does not return account details", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 200, headers: { "content-type": "application/json" } })),
    );
    await expect(antigravityProvider.ping(auth("ya29.antigravity-test-token-000012"))).rejects.toThrow();
  });

  it("validates antigravity bearer tokens", () => {
    expect(antigravityProvider.validateKey("short")).toBe(false);
    expect(antigravityProvider.validateKey("ya29.antigravity-test-token")).toBe(true);
  });
});

const quota = {
  groups: [
    {
      buckets: [
        {
          bucketId: "gemini-weekly",
          displayName: "Weekly Limit Remaining",
          window: "weekly",
          resetTime: "2026-12-29T11:08:23Z",
          remainingFraction: 1,
          description:
            "You have used some of your weekly limit, it will fully refresh in 6 days, 20 hours.",
        },
        {
          bucketId: "gemini-5h",
          displayName: "Five Hour Limit Remaining",
          window: "5h",
          resetTime: "2026-12-22T16:08:23Z",
          remainingFraction: 0.25,
          description:
            "You have used some of your 5-hour limit, it will fully refresh in 1 hour, 44 minutes.",
        },
      ],
      displayName: "Gemini Models",
      description: "Models within this group: Gemini Helium, Gemini Hydrogen",
    },
  ],
  description:
    "Within each group, models share a weekly limit and a 5-hour limit.",
};

describe("antigravity usage", () => {
  it("maps retrieveUserQuotaSummary buckets to percent-remaining breakdowns", () => {
    const balance = antigravityBalanceFromQuota(quota, {
      plan: "Google AI Pro · Trial",
    });
    expect(balance.provider).toBe("antigravity");
    expect(balance.plan).toBe("Google AI Pro · Trial");
    expect(balance.breakdowns).toEqual([
      {
        label: "Gemini Models · Weekly Limit Remaining",
        used: 0,
        limit: 100,
        overages: 0,
        unit: "percent",
        nextResetAt: Date.parse("2026-12-29T11:08:23Z"),
        description: "Models within this group: Gemini Helium, Gemini Hydrogen",
      },
      {
        label: "Gemini Models · Five Hour Limit Remaining",
        used: 75,
        limit: 100,
        overages: 0,
        unit: "percent",
        nextResetAt: Date.parse("2026-12-22T16:08:23Z"),
      },
    ]);
    expect(balance.nextResetAt).toBe(Date.parse("2026-12-22T16:08:23Z"));
    expect(balance.fetchedAt).toBeGreaterThan(0);
  });

  it("renders account details, credits, resets and quota descriptions like the ChatGPT section", () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 11, 22, 14, 0, 0));
    const balance = antigravityBalanceFromQuota(
      {
        ...quota,
        bankedResets: [
          { resetId: "reset-1", remainingCount: 2 },
          { resetId: "reset-2", remainingCount: 1 },
        ],
      },
      {
        email: "fixture@example.com",
        accountId: "109728418896572257585",
        name: "Fixture User",
        plan: "Google AI Pro · Trial",
        planId: "g1-pro-tier",
        region: "IN",
        project: "proj-live",
        availableCredits: [
          { creditType: "GOOGLE_ONE_AI", minimumCreditAmountForUsage: "50" },
        ],
      },
    );
    expect(balance.accountId).toBe("109728418896572257585");
    expect(balance.accountEmail).toBe("fixture@example.com");
    expect(balance.resetsRemaining).toBe(3);
    expect(balance.credits).toEqual({
      unlimited: false,
      available: true,
      label: "GOOGLE_ONE_AI (min 50)",
    });
    const body = formatProviderBalanceSection("Google Antigravity", {
      state: "ready",
      balance,
    });
    expect(body).toContain("## Google Antigravity balance");
    expect(body).toContain("account: `fixture@example.com`");
    expect(body).toContain("plan: **Google AI Pro · Trial**");
    expect(body).toContain("account name: Fixture User");
    expect(body).toContain("account id: `109728418896572257585`");
    expect(body).toContain("plan id: g1-pro-tier");
    expect(body).toContain("region: IN");
    expect(body).toContain("project: proj-live");
    expect(body).toContain("resets remaining: **3**");
    expect(body).toContain(
      "gemini models · weekly limit remaining: **100% remaining** · 0% used",
    );
    expect(body).toContain("resets: 2026-12-29 11:08:23 UTC (in 165h:09m)");
    expect(body).toContain(
      "_Models within this group: Gemini Helium, Gemini Hydrogen_",
    );
    expect(body).toContain(
      "gemini models · five hour limit remaining: **25% remaining** · 75% used",
    );
    expect(body).toContain("resets: 2026-12-22 16:08:23 UTC (in 02h:09m)");
    expect(body).toContain("credits: available · GOOGLE_ONE_AI (min 50)");
    expect(body).toContain("next reset: 2026-12-22 (in 1 day)");
    expect(body).not.toContain("Within each group");
  });

  it("rejects quota payloads without buckets", () => {
    expect(() => antigravityBalanceFromQuota({ groups: [] })).toThrow(/no quota buckets/);
    expect(() => antigravityBalanceFromQuota(null)).toThrow(/Invalid Antigravity quota response/);
  });

  it("fetches the agy profile, account, region and quota and caches the profile per token", async () => {
    const calls: Array<{
      url: string;
      method: string;
      headers: Record<string, string>;
      body: unknown;
    }> = [];
    vi.stubGlobal("fetch", usageFetch({ calls }));
    const token = "ya29.antigravity-test-token-000011";
    const balance = await fetchAntigravityUsage(auth(token));
    expect(calls.map((call) => call.url)).toEqual([
      OAUTH_USERINFO_URL,
      LOAD_CODE_ASSIST_URL,
      FETCH_USER_INFO_URL,
      RETRIEVE_QUOTA_URL,
    ]);
    expect(calls[0]).toMatchObject({
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        "User-Agent": "Go-http-client/1.1",
      },
    });
    expect(calls[1]!.body).toEqual({ metadata: { ideType: "ANTIGRAVITY" } });
    expect(calls[2]!.body).toEqual({ project: "proj-live" });
    expect(calls[3]!.body).toEqual({ project: "proj-live" });
    expect(balance).toMatchObject({
      provider: "antigravity",
      accountId: "109728418896572257585",
      accountEmail: "fixture@example.com",
      plan: "Google AI Pro · Trial",
      details: [
        { label: "account name", value: "Fixture User" },
        { label: "account id", value: "`109728418896572257585`" },
        { label: "plan id", value: "g1-pro-tier" },
        { label: "region", value: "IN" },
        { label: "project", value: "proj-live" },
      ],
      credits: {
        unlimited: false,
        available: true,
        label: "GOOGLE_ONE_AI (min 50)",
      },
    });
    const refreshed = await fetchAntigravityUsage(auth(token));
    expect(calls).toHaveLength(5);
    expect(calls[4]!.url).toBe(RETRIEVE_QUOTA_URL);
    expect(calls[4]!.body).toEqual({ project: "proj-live" });
    expect(refreshed.accountEmail).toBe("fixture@example.com");
    expect(refreshed.breakdowns).toHaveLength(2);
  });

  it("uses the stored auth method on account and quota RPCs", async () => {
    const calls: Array<{
      url: string;
      method: string;
      headers: Record<string, string>;
      body: unknown;
    }> = [];
    const token = "ya29.antigravity-business-usage-0001";
    await appendProviderKey("antigravity", token, { authMethod: "business" });
    vi.stubGlobal("fetch", usageFetch({ calls }));
    await fetchAntigravityUsage(auth(token));
    const rpcCalls = calls.filter((call) => call.url !== OAUTH_USERINFO_URL);
    expect(rpcCalls).toHaveLength(3);
    for (const call of rpcCalls) {
      expect(call.headers["X-Aicode-Account-Track"]).toBe("business");
      expect(call.headers["User-Agent"]).toContain("auth_method=business)");
    }
  });

  it("omits the project when the account has none", async () => {
    const calls: Array<{
      url: string;
      method: string;
      headers: Record<string, string>;
      body: unknown;
    }> = [];
    vi.stubGlobal(
      "fetch",
      usageFetch({
        calls,
        account: () =>
          jsonResponse({
            allowedTiers: [
              {
                id: "standard-tier",
                name: "Antigravity",
                userDefinedCloudaicompanionProject: true,
                isDefault: true,
              },
            ],
          }),
      }),
    );
    const balance = await fetchAntigravityUsage(
      auth("ya29.antigravity-test-token-000014"),
    );
    expect(calls[2]!.body).toEqual({});
    expect(calls[3]!.body).toEqual({});
    expect(balance.details?.some((detail) => detail.label === "project")).toBe(false);
    expect(balance.accountEmail).toBe("fixture@example.com");
  });

  it("falls back to the loadCodeAssist upgrade email when profile lookups fail", async () => {
    vi.stubGlobal(
      "fetch",
      usageFetch({
        userinfo: () => jsonResponse({ error: { code: 403, message: "forbidden" } }, 403),
        fetchUserInfo: () => new Response("", { status: 500 }),
      }),
    );
    const balance = await fetchAntigravityUsage(
      auth("ya29.antigravity-test-token-000013"),
    );
    expect(balance.accountEmail).toBe("fixture@example.com");
    expect(balance.accountId).toBe("fixture@example.com");
    expect(balance.details).toEqual([
      { label: "plan id", value: "g1-pro-tier" },
      { label: "project", value: "proj-live" },
    ]);
    expect(balance.breakdowns).toHaveLength(2);
  });

  it("renders the antigravity balance section in /usage", async () => {
    const token = "ya29.antigravity-usage-token-0001";
    await appendProviderKey("antigravity", token, {
      refreshToken: "refresh-usage",
      expiresAt: Date.now() + 60 * 60 * 1000,
    });
    vi.stubGlobal("fetch", usageFetch());
    const openedBodies: string[] = [];
    const services = {
      session: {
        getState: () => ({ sessionId: "s", provider: "antigravity", title: undefined }),
        usageReport: () => ({
          routes: [],
          totals: { routes: 0, requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, apis: [], charges: [] },
        }),
        subscribe: () => () => {},
        notifyExternalUpdate: () => {},
        notice: () => {},
      },
      overlay: {
        openPager: (_title: string, body: string) => {
          openedBodies.push(body);
          return true;
        },
      },
    };
    handleUsage(services as never);
    await vi.waitFor(() => {
      expect(getProviderBalanceSnapshot("antigravity").state).toBe("ready");
    });
    handleUsage(services as never);
    expect(openedBodies.length).toBeGreaterThanOrEqual(2);
    const body = openedBodies.at(-1)!;
    expect(body).toContain("## Google Antigravity balance");
    expect(body).toContain("account: `fixture@example.com`");
    expect(body).toContain("plan: **Google AI Pro · Trial**");
    expect(body).toContain("account name: Fixture User");
    expect(body).toContain("account id: `109728418896572257585`");
    expect(body).toContain("plan id: g1-pro-tier");
    expect(body).toContain("region: IN");
    expect(body).toContain("project: proj-live");
    expect(body).toContain(
      "gemini models · weekly limit remaining: **100% remaining** · 0% used",
    );
    expect(body).toContain(
      "gemini models · five hour limit remaining: **25% remaining** · 75% used",
    );
    expect(body).toContain("resets: 2026-12-29 11:08:23 UTC");
    expect(body).toContain("resets: 2026-12-22 16:08:23 UTC");
    expect(body).toContain("credits: available · GOOGLE_ONE_AI (min 50)");
    expect(body).not.toContain(token);
  });
});
