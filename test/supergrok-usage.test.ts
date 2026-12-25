import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchSupergrokUsage, supergrokBalanceFromUsage } from "../src/llm/supergrok/supergrok-usage.js";
import { callsTo, fixtureKey, stubXai } from "./helpers/supergrok-fixtures.js";

const CREDITS = "/v1/billing?format=credits";
const USER = "/v1/user?include=subscription";
const soon = new Date(Date.now() + 86_400_000).toISOString();
const week = { type: "USAGE_PERIOD_TYPE_WEEKLY", start: "2026-01-01T00:00:00Z", end: soon };

afterEach(() => vi.unstubAllGlobals());

describe("Grok subscription usage", () => {
  it("reports the account, plan, weekly limit, product shares and extra credit", async () => {
    const calls = stubXai({
      [CREDITS]: Response.json({ config: {
        creditUsagePercent: 42.5, currentPeriod: week,
        productUsage: [{ product: "GrokBuild", usagePercent: 30 }, { product: "Api" }],
        onDemandCap: { val: 5000 }, onDemandUsed: { val: 1250 }, prepaidBalance: { val: 700 },
      } }),
      [USER]: Response.json({ userId: "one", email: "live@test.invalid", subscriptionTier: "SuperGrok" }),
    });
    const selected = vi.fn();
    const balance = await fetchSupergrokUsage({ apiKey: fixtureKey("one") }, selected);
    expect(selected).toHaveBeenCalledWith("one");
    expect(balance).toMatchObject({
      provider: "supergrok", accountId: "one", accountEmail: "live@test.invalid", plan: "SuperGrok", limitReached: false,
      credits: { remaining: 7, unlimited: false },
      details: [{ label: "Grok Build usage", value: "30% of the plan limit" }, { label: "Api usage", value: "0% of the plan limit" }],
      breakdowns: [
        { label: "Weekly limit", used: 42.5, limit: 100, unit: "percent", nextResetAt: Date.parse(soon) },
        { label: "Pay as you go (USD)", used: 12.5, limit: 50 },
      ],
    });
    expect(callsTo(calls, "/v1/billing")).toHaveLength(1);
  });

  it("uses the monthly quota for unified-billing accounts that omit a weekly percentage", async () => {
    stubXai({
      [CREDITS]: Response.json({ config: { isUnifiedBillingUser: true, currentPeriod: week } }),
      "/v1/billing": Response.json({ config: { monthlyLimit: { val: 2000 }, used: { val: 2000 }, billingPeriodEnd: soon } }),
      [USER]: new Response("down", { status: 503 }),
    });
    expect(await fetchSupergrokUsage({ apiKey: fixtureKey("one") })).toMatchObject({
      accountEmail: "one@test.invalid", limitReached: true, breakdowns: [{ label: "Monthly limit", used: 100, nextResetAt: Date.parse(soon) }],
    });
  });

  it("treats a missing percentage in an active period as unused", () => {
    const balance = supergrokBalanceFromUsage({ credits: { config: { currentPeriod: week } }, billing: { config: {} } });
    expect(balance.breakdowns).toMatchObject([{ label: "Weekly limit", used: 0 }]);
  });

  it("rejects responses without usage details", () => {
    expect(() => supergrokBalanceFromUsage({ credits: { config: null } })).toThrow(/no subscription usage/);
  });
});
