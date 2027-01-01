import { afterEach, describe, expect, it, vi } from "vitest";
import {
  actionFromUrl,
  EngagementPolicyEngine,
  engagementActionForToolCall,
  engagementActionsForToolCall,
  evaluateEngagementAction,
  evaluateInteractiveEngagementInput,
} from "../src/safety/engagement-policy.js";
import type { EngagementScope } from "../src/store/scope.js";
import { outOfScopeToolMessage, scopeContextMessage } from "../src/agent/scope-context.js";

const scope: EngagementScope = {
  name: "local fixture",
  authorizedTargets: ["app.test", "127.0.0.1"],
  excludedTargets: ["admin.app.test"],
  allowedPhases: ["recon", "enumeration"],
  allowedPorts: [80, 443, 8080],
  allowedPaths: ["/api", "/health"],
  allowedMethods: ["GET", "POST"],
  maxRate: 2,
  maxConcurrency: 1,
  expiresAt: "2099-01-01T00:00:00.000Z",
};

describe("engagement target-aware policy matrix", () => {
  it("carries REPL target and port state into effect-time authorization", () => {
    const restricted = {
      ...scope,
      authorizedTargets: ["10.0.0.5"],
      allowedPorts: [443],
      allowedPhases: ["exploitation" as const],
    };
    const target = evaluateInteractiveEngagementInput(restricted, {}, "set RHOSTS 10.0.0.5");
    const port = evaluateInteractiveEngagementInput(restricted, target.state, "set RPORT 8443");
    const run = evaluateInteractiveEngagementInput(restricted, port.state, "run");
    expect(run.effectful).toBe(true);
    expect(run.decision).toMatchObject({ allowed: false, reason: expect.stringMatching(/port/) });
    const expired = evaluateInteractiveEngagementInput(
      { ...restricted, expiresAt: "2020-01-01T00:00:00.000Z" },
      port.state,
      "run",
      Date.parse("2026-01-01T00:00:00Z"),
    );
    expect(expired.decision).toMatchObject({ allowed: false, reason: expect.stringMatching(/time window/) });
  });
  it("enforces target, exclusion, phase, port, path, and method", () => {
    expect(evaluateEngagementAction(scope, actionFromUrl({ url: "https://app.test/api/users", method: "POST" })).allowed).toBe(true);
    expect(evaluateEngagementAction(scope, actionFromUrl({ url: "https://admin.app.test/api" })).reason).toMatch(/excluded|not authorized/);
    expect(evaluateEngagementAction(scope, actionFromUrl({ url: "https://evil.test/api" })).allowed).toBe(false);
    expect(evaluateEngagementAction(scope, actionFromUrl({ url: "https://app.test/private" })).reason).toMatch(/path/);
    expect(evaluateEngagementAction(scope, actionFromUrl({ url: "https://app.test/api", method: "DELETE" })).reason).toMatch(/method/);
    expect(evaluateEngagementAction(scope, { ...actionFromUrl({ url: "https://app.test/api" }), phase: "exploitation" }).reason).toMatch(/phase/);
    expect(evaluateEngagementAction(scope, actionFromUrl({ url: "https://app.test:8443/api" })).reason).toMatch(/port/);
  });

  it("distinguishes a managed lookup refusal from the rules for public research", () => {
    const rules = { authorizedTargets: ["ccrum.in"], excludedTargets: ["*.ccrum.in"] };
    const action = actionFromUrl({ url: "https://ccrum.ayush.gov.in/notices" });
    const decision = evaluateEngagementAction(rules, action);
    expect(decision).toMatchObject({ allowed: false, reason: "target is not authorized: ccrum.ayush.gov.in" });
    const message = outOfScopeToolMessage({ target: action.target, reason: decision.reason, allowed: rules.authorizedTargets });
    expect(message).toContain("tool call was not run for ccrum.ayush.gov.in");
    expect(message).toContain("For ordinary public lookups, use web.search or web.fetch");
    expect(message).not.toContain("using only in-scope targets");
  });

  it("shows expired rules because exclusions still apply to public lookups", () => {
    const context = scopeContextMessage({ ...scope, expiresAt: "2000-01-01T00:00:00Z" });
    expect(context).toContain("engagement scope has expired");
    expect(context).toContain("In scope: app.test, 127.0.0.1");
    expect(context).toContain("Excluded: admin.app.test");
    expect(context).toContain("only Excluded applies to public lookups");
  });

  it("blocks every out-of-scope redirect hop and DNS rebinding address", () => {
    expect(evaluateEngagementAction(scope, actionFromUrl({
      url: "https://app.test/api",
      redirectChain: ["https://app.test/health", "https://evil.test/steal"],
    }))).toMatchObject({ allowed: false, reason: expect.stringMatching(/redirect/) });
    expect(evaluateEngagementAction(scope, actionFromUrl({
      url: "http://127.0.0.1:8080/api",
      resolvedAddresses: ["127.0.0.1", "10.0.0.9"],
    }))).toMatchObject({ allowed: false, reason: expect.stringMatching(/DNS/) });
  });

  it("allows hostname-only public DNS while retaining IP constraints and explicit exclusions", () => {
    const publicHost = { authorizedTargets: ["=app.test"], excludedTargets: ["203.0.113.66"] };
    const resolve = (addresses: string[]) => actionFromUrl({ url: "https://app.test/", resolvedAddresses: addresses });
    expect(evaluateEngagementAction(publicHost, resolve(["203.0.113.10", "2001:db8::1"])).allowed).toBe(true);
    for (const addresses of [[], ["10.0.0.9"], ["203.0.113.10", "203.0.113.66"]]) {
      expect(evaluateEngagementAction(publicHost, resolve(addresses)).reason).toMatch(/DNS/);
    }
    const pinned = { ...publicHost, authorizedTargets: ["=app.test", "10.0.0.0/24"] };
    expect(evaluateEngagementAction(pinned, resolve(["10.0.0.9"])).allowed).toBe(true);
    expect(evaluateEngagementAction(pinned, resolve(["203.0.113.10"])).allowed).toBe(false);
  });

  it("checks explicitly scoped loopback and ambiguous HTTP paths", () => {
    expect(evaluateEngagementAction(scope, actionFromUrl({ url: "http://127.0.0.1:8081/api" })).reason).toMatch(/port/);
    expect(evaluateEngagementAction(scope, actionFromUrl({ url: "https://app.test/api/items%2Fsummary" })).reason).toMatch(/path/);
    expect(evaluateEngagementAction({ ...scope, excludedTargets: ["127.0.0.1"] }, actionFromUrl({ url: "http://127.0.0.1/api" })).allowed).toBe(false);
  });

  it("enforces token-bucket rate and concurrency using a fake clock", () => {
    let now = Date.parse("2026-01-01T00:00:00Z");
    const engine = new EngagementPolicyEngine(() => now);
    const action = actionFromUrl({ url: "https://app.test/api" });
    const first = engine.acquire(scope, action);
    expect(first.decision.allowed).toBe(true);
    expect(engine.acquire(scope, action).decision.reason).toMatch(/concurrency/);
    first.release();
    const second = engine.acquire(scope, action);
    expect(second.decision.allowed).toBe(true);
    second.release();
    expect(engine.acquire(scope, action).decision.reason).toMatch(/rate/);
    now += 500;
    // Half a second at 2/s replenishes one token.
    const replenished = engine.acquire(scope, action);
    expect(replenished.decision.allowed).toBe(true);
    replenished.release();
  });

  it("classifies active HTTP and adversarial background shell capabilities by action", () => {
    expect(engagementActionForToolCall({ name: "shell.exec", args: { command: "hydra -l admin -P words.txt app.test", background: "always" } })).toMatchObject({
      target: "app.test",
      phase: "exploitation",
      capability: "exploitation",
    });
    expect(engagementActionForToolCall({ name: "shell.exec", args: { command: "launchctl load persistence.plist app.test", background: "always" } })).toMatchObject({
      phase: "post-exploitation",
      capability: "persistence",
    });
    expect(engagementActionForToolCall({ name: "shell.exec", args: { command: "rm -rf /tmp/data app.test" } })).toMatchObject({
      phase: "post-exploitation",
      capability: "destructive",
    });
  });

  it("does not treat URLs in local text searches as network destinations", () => {
    const call = { name: "shell.exec", args: { command: "rg -F -- 'https://paniket.example/mlb.example' docs" } };
    expect(engagementActionsForToolCall(call)).toEqual([]);
  });

  it("handles malformed URL-like text and checks every mixed target", () => {
    expect(
      engagementActionForToolCall({
        name: "shell.exec",
        args: { command: "rg 'https://app.test|/api' src" },
      }),
    ).toBeUndefined();
    const actions = engagementActionsForToolCall({
      name: "shell.exec",
      args: { command: "nmap app.test evil.test" },
    });
    expect(actions.map((action) => action.target).sort()).toEqual([
      "app.test",
      "evil.test",
    ]);
    expect(actions.map((action) => evaluateEngagementAction(scope, action).allowed)).toEqual([
      true,
      false,
    ]);
  });

  it("enforces the configured time window with an injected clock", () => {
    const expired = { ...scope, expiresAt: "2020-01-01T00:00:00Z" };
    expect(evaluateEngagementAction(expired, actionFromUrl({ url: "https://app.test/api" }), Date.parse("2026-01-01T00:00:00Z"))).toMatchObject({ allowed: false, reason: expect.stringMatching(/time window/) });
  });

  it("fails closed on invalid configured policy instead of treating it as disabled", () => {
    const action = actionFromUrl({ url: "https://app.test/api" });
    expect(evaluateEngagementAction({ authorizedTargets: [], configurationError: true }, action)).toMatchObject({ allowed: false, reason: expect.stringMatching(/invalid/i) });
    expect(evaluateEngagementAction({ ...scope, expiresAt: "bad date" }, action)).toMatchObject({ allowed: false, reason: expect.stringMatching(/time window/i) });
  });

  it("supports fractional rate limits and keeps active leases across policy edits", () => {
    let now = 0;
    const engine = new EngagementPolicyEngine(() => now);
    const action = actionFromUrl({ url: "https://app.test/api" });
    const restricted = { ...scope, maxRate: 0.5 };
    const first = engine.acquire(restricted, action);
    expect(first.decision.allowed).toBe(true);
    first.release();
    now = 1_999;
    expect(engine.acquire(restricted, action).decision.reason).toMatch(/rate/);
    now = 2_000;
    const second = engine.acquire(restricted, action);
    expect(second.decision.allowed).toBe(true);
    const edited = { ...restricted, updatedAt: "now" };
    expect(engine.acquire(edited, action).decision.reason).toMatch(/concurrency/);
    second.release();
    now = 4_000;
    expect(engine.acquire(edited, action).decision.allowed).toBe(true);
  });

  it("enforces exclusions even when the session has not authorized any target work", () => {
    const exclusionsOnly = { authorizedTargets: [], excludedTargets: ["=restricted.example"] };
    expect(evaluateEngagementAction(exclusionsOnly, actionFromUrl({ url: "https://restricted.example" }))).toMatchObject({ allowed: false, reason: expect.stringMatching(/explicitly excluded/) });
    expect(evaluateEngagementAction(exclusionsOnly, actionFromUrl({ url: "https://unlisted.example" }))).toMatchObject({ allowed: false, reason: expect.stringMatching(/not authorized/) });
    expect(evaluateEngagementAction(exclusionsOnly, actionFromUrl({ url: "http://localhost/" })).allowed).toBe(true);
  });

  it("treats empty/missing scope as disabled (allows active recon)", () => {
    expect(
      evaluateEngagementAction(
        undefined,
        actionFromUrl({ url: "https://anywhere.test/" }),
      ),
    ).toMatchObject({
      allowed: true,
      reason: expect.stringMatching(/disabled|no authorized/i),
    });
    expect(
      evaluateEngagementAction(
        { authorizedTargets: [] },
        actionFromUrl({ url: "https://anywhere.test/" }),
      ).allowed,
    ).toBe(true);
  });

  it("never blocks local-dev loopback GET/HEAD even with a remote engagement scope", () => {
    // Leftover pentest scope (remote targets only) must not block coding verify.
    const remoteOnly: EngagementScope = {
      authorizedTargets: ["evil-pentest.example"],
      expiresAt: "2099-01-01T00:00:00.000Z",
    };
    expect(
      evaluateEngagementAction(
        remoteOnly,
        actionFromUrl({ url: "http://localhost:5173/", method: "GET" }),
      ),
    ).toMatchObject({ allowed: true, reason: expect.stringMatching(/loopback|local/) });
    expect(
      evaluateEngagementAction(
        remoteOnly,
        actionFromUrl({ url: "http://127.0.0.1:3000/", method: "HEAD" }),
      ).allowed,
    ).toBe(true);
    expect(
      engagementActionForToolCall({
        name: "shell.exec",
        args: {
          command:
            'curl -s -o /dev/null -w "%{http_code}" http://localhost:5173/',
        },
      }),
    ).toBeUndefined();
  });
});

describe("engagement policy waits for free capacity", () => {
  const app = actionFromUrl({ url: "https://app.test/api" });
  const rated: EngagementScope = { authorizedTargets: ["app.test"], excludedTargets: ["admin.app.test"], maxRate: 2 };
  const single: EngagementScope = { authorizedTargets: ["app.test"], maxConcurrency: 1 };
  const live = () => new AbortController().signal;

  afterEach(() => vi.useRealTimers());

  it("waits for rate tokens in arrival order and reports the time waited", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00Z") });
    const engine = new EngagementPolicyEngine();
    const granted: number[] = [];
    const leases = [1, 2, 3, 4].map((n) => engine.acquireReady(rated, app, live()).then((lease) => {
      granted.push(n);
      return lease;
    }));
    await vi.advanceTimersByTimeAsync(0);
    expect(granted).toEqual([1, 2]);
    await vi.advanceTimersByTimeAsync(499);
    expect(granted).toEqual([1, 2]);
    await vi.advanceTimersByTimeAsync(1);
    expect(granted).toEqual([1, 2, 3]);
    await vi.advanceTimersByTimeAsync(500);
    const results = await Promise.all(leases);
    expect(granted).toEqual([1, 2, 3, 4]);
    expect(results.map((lease) => lease.waitedMs)).toEqual([0, 0, 500, 1000]);
    expect(results.every((lease) => lease.decision.allowed)).toBe(true);
  });

  it("waits for a concurrency slot that acquire and acquireReady leases share", async () => {
    const engine = new EngagementPolicyEngine();
    const first = engine.acquire(single, app);
    const order: string[] = [];
    const second = engine.acquireReady(single, app, live()).then((lease) => { order.push("second"); return lease; });
    const third = engine.acquireReady(single, app, live()).then((lease) => { order.push("third"); return lease; });
    await Promise.resolve();
    expect(order).toEqual([]);
    expect(engine.acquire(single, app).decision.reason).toMatch(/concurrency/);
    first.release();
    (await second).release();
    await third;
    expect(order).toEqual(["second", "third"]);
  });

  it("re-checks the authorization window before granting a queued lease", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00Z") });
    const engine = new EngagementPolicyEngine();
    const expiring: EngagementScope = { ...single, expiresAt: "2026-01-01T00:00:01Z" };
    const held = engine.acquire(expiring, app);
    const queued = engine.acquireReady(expiring, app, live());
    await vi.advanceTimersByTimeAsync(2000);
    held.release();
    const lease = await queued;
    expect(lease.decision.allowed).toBe(false);
    expect(engine.acquire(single, app).decision.allowed).toBe(true);
  });

  it("cancels a wait on abort and serves the next caller", async () => {
    const engine = new EngagementPolicyEngine();
    const held = engine.acquire(single, app);
    const controller = new AbortController();
    const cancelled = engine.acquireReady(single, app, controller.signal);
    const next = engine.acquireReady(single, app, live());
    controller.abort(new Error("paused"));
    await expect(cancelled).rejects.toThrow("paused");
    held.release();
    await expect(next).resolves.toMatchObject({ decision: { allowed: true } });
    const aborted = new AbortController();
    aborted.abort(new Error("stopped"));
    await expect(engine.acquireReady(single, app, aborted.signal)).rejects.toThrow("stopped");
  });

  it("refuses scope violations and limits that can never free at once", async () => {
    const engine = new EngagementPolicyEngine();
    const held = engine.acquire(single, app);
    const excluded = await engine.acquireReady({ ...single, excludedTargets: ["admin.app.test"] }, actionFromUrl({ url: "https://admin.app.test/" }), live());
    expect(excluded).toMatchObject({ waitedMs: 0, decision: { allowed: false, reason: expect.stringMatching(/explicitly excluded/) } });
    const unlisted = await engine.acquireReady(single, actionFromUrl({ url: "https://other.test/" }), live());
    expect(unlisted.decision).toMatchObject({ allowed: false, reason: expect.stringMatching(/not authorized/) });
    const closed = await engine.acquireReady({ ...rated, maxRate: 0 }, app, live());
    expect(closed.decision).toMatchObject({ allowed: false, reason: "engagement rate limit reached" });
    const none = await engine.acquireReady({ ...single, maxConcurrency: 0 }, app, live());
    expect(none.decision).toMatchObject({ allowed: false, reason: "engagement concurrency limit reached" });
    held.release();
  });
});
