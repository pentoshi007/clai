import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ensureProviderBalancePolling,
  getProviderBalanceSnapshot,
  kiroBalanceFromLimits,
  resetProviderBalancesForTesting,
  subscribeProviderBalances,
} from "../src/llm/provider-balance.js";
import { formatProviderBalanceSection } from "../src/ui-core/commands/session-commands.js";

function limits(used: number, limit = 50) {
  return {
    subscriptionTitle: "KIRO FREE",
    nextDateReset: 1790812800,
    breakdowns: [
      {
        resourceType: "CREDIT",
        displayNamePlural: "Credits",
        currentUsage: used,
        usageLimit: limit,
        currentOverages: 0,
      },
    ],
  };
}

describe("provider balance tracker", () => {
  afterEach(() => {
    resetProviderBalancesForTesting();
    vi.useRealTimers();
  });

  it("converts kiro usage limits into a balance snapshot", () => {
    const balance = kiroBalanceFromLimits(limits(12.5));
    expect(balance.provider).toBe("kiro");
    expect(balance.plan).toBe("KIRO FREE");
    expect(balance.breakdowns[0]).toMatchObject({ label: "Credits", used: 12.5, limit: 50 });
    expect(balance.fetchedAt).toBeGreaterThan(0);
  });

  it("polls repeatedly and keeps the balance present across reads", async () => {
    vi.useFakeTimers();
    let fetchCount = 0;
    ensureProviderBalancePolling(
      "kiro",
      async () => {
        fetchCount += 1;
        return kiroBalanceFromLimits(limits(fetchCount));
      },
      1000,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(getProviderBalanceSnapshot("kiro").state).toBe("ready");
    const first = getProviderBalanceSnapshot("kiro").balance;
    expect(first?.breakdowns[0]?.used).toBe(1);

    await vi.advanceTimersByTimeAsync(3000);
    expect(fetchCount).toBeGreaterThanOrEqual(4);
    const later = getProviderBalanceSnapshot("kiro").balance;
    expect(later?.breakdowns[0]?.used).toBe(fetchCount);
    expect(getProviderBalanceSnapshot("kiro").state).toBe("ready");
    vi.useRealTimers();
  });

  it("shares one poll until the last view closes and ignores late results from a previous account", async () => {
    vi.useFakeTimers();
    const balance = (accountId: string) => ({
      provider: "codex" as const, accountId, accountEmail: `${accountId}@example.org`, breakdowns: [], fetchedAt: Date.now(),
    });
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const fetcher = vi.fn(async () => {
      await pending;
      return balance("old");
    });
    const closeFirst = ensureProviderBalancePolling("codex", fetcher, 1000);
    const closeSecond = ensureProviderBalancePolling("codex", fetcher, 1000);
    closeFirst();
    closeFirst();
    await vi.advanceTimersByTimeAsync(2000);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(getProviderBalanceSnapshot("codex").state).toBe("loading");
    closeSecond();
    expect(getProviderBalanceSnapshot("codex").state).toBe("idle");
    const current = vi.fn(async () => balance("current"));
    const close = ensureProviderBalancePolling("codex", current, 1000);
    await vi.advanceTimersByTimeAsync(0);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(getProviderBalanceSnapshot("codex").balance?.accountEmail).toBe("current@example.org");
    close();
    await vi.advanceTimersByTimeAsync(2000);
    expect(current).toHaveBeenCalledOnce();
    expect(getProviderBalanceSnapshot("codex").state).toBe("idle");
  });

  it("clears the previous account when a new account's balance is unavailable", async () => {
    vi.useFakeTimers();
    let accountId = "first";
    const close = ensureProviderBalancePolling("codex", async (selectAccount) => {
      selectAccount(accountId);
      if (accountId === "second") throw new Error("offline");
      return { provider: "codex", accountId, accountEmail: "first@example.org", breakdowns: [], fetchedAt: Date.now() };
    }, 1000);
    await vi.advanceTimersByTimeAsync(0);
    expect(getProviderBalanceSnapshot("codex").balance?.accountEmail).toBe("first@example.org");
    accountId = "second";
    await vi.advanceTimersByTimeAsync(1000);
    expect(getProviderBalanceSnapshot("codex")).toEqual({ state: "error" });
    close();
  });

  it("keeps showing the last known balance when a refresh fails", async () => {
    vi.useFakeTimers();
    let calls = 0;
    ensureProviderBalancePolling(
      "kiro",
      async () => {
        calls += 1;
        if (calls > 1) throw new Error("network down");
        return kiroBalanceFromLimits(limits(7));
      },
      1000,
    );
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1000);
    const snapshot = getProviderBalanceSnapshot("kiro");
    expect(snapshot.state).toBe("error");
    expect(snapshot.balance?.breakdowns[0]?.used).toBe(7);
    const rendered = formatProviderBalanceSection("Kiro AI", snapshot);
    expect(rendered).toContain("Kiro AI balance");
    expect(rendered).toContain("7 / 50");
    expect(rendered).toContain("43 remaining");
    expect(rendered).toContain("stale");
    vi.useRealTimers();
  });

  it("notifies subscribers on each refresh", async () => {
    vi.useFakeTimers();
    let notified = 0;
    const unsubscribe = subscribeProviderBalances(() => {
      notified += 1;
    });
    ensureProviderBalancePolling("kiro", async () => kiroBalanceFromLimits(limits(1)), 1000);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(2000);
    expect(notified).toBeGreaterThanOrEqual(3);
    unsubscribe();
    vi.useRealTimers();
  });

  it("formats a loading and idle state without a balance", () => {
    expect(formatProviderBalanceSection("Kiro AI", { state: "loading" })).toContain("fetching live balance");
    expect(formatProviderBalanceSection("Kiro AI", { state: "idle" })).not.toContain("remaining");
  });

  it("maps active additional kiro credits, drops expired cached bonuses, and sums per-pool remaining", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-29T18:00:00.000Z"));

    const balance = kiroBalanceFromLimits({
      subscriptionTitle: "KIRO PRO",
      breakdowns: [
        {
          resourceType: "CREDIT",
          displayNamePlural: "Credits",
          currentUsage: 125,
          usageLimit: 120,
          currentOverages: 5,
          bonuses: [
            {
              displayName: "Short bonus",
              status: "ACTIVE",
              currentUsage: 10,
              usageLimit: 100,
              expiresAt: Math.floor(Date.parse("2026-12-30T18:00:00.000Z") / 1000),
            },
          ],
          freeTrialInfo: {
            status: "ACTIVE",
            currentUsage: 0,
            usageLimit: 50,
            expiresAt: Math.floor(Date.parse("2027-01-28T18:00:00.000Z") / 1000),
          },
          addOnTotalUsage: 50,
          addOnTotalLimit: 500,
          addOns: [
            {
              currentUsage: 20,
              usageLimit: 300,
              expiresAt: Math.floor(Date.parse("2027-02-28T18:00:00.000Z") / 1000),
            },
            {
              currentUsage: 30,
              usageLimit: 200,
              expiresAt: Math.floor(Date.parse("2026-12-01T00:00:00.000Z") / 1000),
            },
          ],
        },
      ],
    });

    expect(balance.additionalCredits).toHaveLength(3);
    expect(balance.additionalCredits?.map((c) => c.kind)).toEqual(["bonus", "trial", "addon"]);
    // 120 base (0 remaining because used=125) + 90 bonus + 50 trial + 280 active add-on = 420 remaining
    const renderedNow = formatProviderBalanceSection("Kiro AI", { state: "ready", balance });
    expect(renderedNow).toContain("total credits: **155 / 570** (27.2% used) · 420 remaining");

    // Advance past Short bonus expiry and ensure cached render excludes it.
    vi.setSystemTime(new Date("2026-12-31T00:00:00.000Z"));
    const renderedLater = formatProviderBalanceSection("Kiro AI", { state: "ready", balance });
    expect(renderedLater).not.toContain("short bonus");
    expect(renderedLater).toContain("total credits: **145 / 470** (30.9% used) · 330 remaining");

    // Fallback to addOnTotalUsage/addOnTotalLimit when individual addOns are absent.
    const aggregate = kiroBalanceFromLimits({
      subscriptionTitle: "KIRO PRO",
      breakdowns: [
        {
          resourceType: "CREDIT",
          displayNamePlural: "Credits",
          currentUsage: 0,
          usageLimit: 100,
          currentOverages: 0,
          addOnTotalUsage: 5,
          addOnTotalLimit: 200,
        },
      ],
    });
    expect(aggregate.additionalCredits).toEqual([
      { label: "Add-on credits", kind: "addon", used: 5, limit: 200 },
    ]);
  });

  it("shows the balance section only when kiro is the active provider", async () => {
    const { handleUsage } = await import("../src/ui-core/commands/session-commands.js");
    const { kiroBalanceFromLimits } = await import("../src/llm/provider-balance.js");

    const openedBodies: string[] = [];
    const makeServices = (provider: string) => ({
      session: {
        getState: () => ({ sessionId: "s", provider, title: undefined }),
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
    });

    ensureProviderBalancePolling("kiro", async () =>
      kiroBalanceFromLimits(limits(3)),
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(getProviderBalanceSnapshot("kiro").state).toBe("ready");

    handleUsage(makeServices("anthropic") as never);
    handleUsage(makeServices("kiro") as never);

    expect(openedBodies).toHaveLength(2);
    expect(openedBodies[0]).not.toContain("Kiro AI balance");
    expect(openedBodies[1]).toContain("Kiro AI balance");
    expect(openedBodies[1]).toContain("3 / 50");
  });
});
