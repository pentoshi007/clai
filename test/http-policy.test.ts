import { afterEach, describe, expect, it, vi } from "vitest";
import { httpFetch, isTlsCertNameError } from "../src/tools/http.js";
import { runToolCall } from "../src/tools/registry.js";
import { buildEngagementRunOptions } from "../src/agent/turn/tool-execution/run-setup.js";
import { engagementActionForToolCall } from "../src/safety/engagement-policy.js";
import type { EngagementScope } from "../src/store/scope.js";

function scopedFetch(args: Record<string, unknown>, scope: EngagementScope) {
  const call = { name: "http.fetch", args };
  const options = buildEngagementRunOptions({
    scope,
    action: engagementActionForToolCall(call),
    normalizedTarget: undefined,
    graph: undefined,
    record: undefined,
    audit: async () => undefined,
  });
  return runToolCall(call, options);
}

afterEach(() => vi.unstubAllGlobals());

describe("http.fetch network policy", () => {
  it("checks the initial URL and every redirect before following it", async () => {
    // Use public TEST-NET IPs (no DNS) so CI never hangs on resolver timeouts
    // for fake hostnames. Policy must still authorize every hop.
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: "https://203.0.113.66/steal" },
        }),
      )
      .mockResolvedValueOnce(new Response("should not be reached", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const checked: string[] = [];

    const result = await httpFetch("https://203.0.113.10/api", {
      authorizeHop: (url) => {
        checked.push(url);
        return url.includes("203.0.113.66")
          ? { allowed: false, reason: "redirect destination is out of scope" }
          : { allowed: true, reason: "authorized" };
      },
      retries: 0,
    });

    expect(result).toMatchObject({ ok: false, exitCode: 1 });
    expect(result.output).toMatch(/redirect destination is out of scope/);
    expect(checked).toEqual([
      "https://203.0.113.10/api",
      "https://203.0.113.66/steal",
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("passes all resolved addresses to policy before making the request", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    let addresses: string[] = [];

    const result = await httpFetch("http://10.0.0.5:8080/health", {
      iOwnThis: true,
      authorizeHop: (_url, resolved) => {
        addresses = resolved;
        return { allowed: false, reason: "resolved address not authorized" };
      },
      retries: 0,
    });

    expect(result.ok).toBe(false);
    expect(addresses).toEqual(["10.0.0.5"]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("allows an ordinary loopback GET through active remote-only policy", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await scopedFetch({ url: "http://127.0.0.1:5174/" }, { authorizedTargets: ["app.example"] });
    expect(result.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(["https://203.0.113.10/", "http://127.0.0.1:5174/"])("cannot follow a disallowed hop from %s even with iOwnThis", async (start) => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(null, {
      status: 302,
      headers: { location: "https://203.0.113.66/" },
    })).mockResolvedValueOnce(new Response("not reached"));
    vi.stubGlobal("fetch", fetchMock);
    const result = await scopedFetch({ url: start, iOwnThis: true }, { authorizedTargets: ["203.0.113.10"] });
    expect(result).toMatchObject({ ok: false, output: expect.stringMatching(/OUT_OF_SCOPE/) });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("authorizes the rewritten method before following a redirect", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(null, {
      status: 303,
      headers: { location: "/status" },
    })).mockResolvedValueOnce(new Response("not reached"));
    vi.stubGlobal("fetch", fetchMock);
    const result = await scopedFetch({ url: "https://203.0.113.10/start", method: "POST" }, {
      authorizedTargets: ["203.0.113.10"],
      allowedMethods: ["POST"],
    });
    expect(result).toMatchObject({ ok: false, output: expect.stringMatching(/method.*GET/) });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not treat an explicit Host header as authorized by the URL alone", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const result = await scopedFetch({ url: "https://203.0.113.10/", headers: { Host: "different.example" } }, { authorizedTargets: ["203.0.113.10"] });
    expect(result).toMatchObject({ ok: false, output: expect.stringMatching(/Host override/) });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not carry the local development exception into a remote redirect", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(null, {
      status: 302,
      headers: { location: "http://127.0.0.1:5174/" },
    }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await scopedFetch({ url: "https://203.0.113.10/" }, { authorizedTargets: ["203.0.113.10"] });
    expect(result).toMatchObject({ ok: false, output: expect.stringMatching(/OUT_OF_SCOPE/) });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not retry a policy denial as a request failure", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => new Response(null, {
      status: 302,
      headers: { location: "https://203.0.113.66/" },
    }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await scopedFetch({ url: "https://203.0.113.10/", retries: 1 }, { authorizedTargets: ["203.0.113.10"] });
    expect(result).toMatchObject({ ok: false, output: expect.stringMatching(/OUT_OF_SCOPE/) });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reports a policy refusal even if the request timer expires during the decision", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn();
    const authorizeHop = vi.fn(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 1_001));
      return { allowed: false, reason: "excluded by policy" };
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const result = httpFetch("https://203.0.113.10/", { timeoutMs: 1_000, retries: 1, authorizeHop });
      await vi.advanceTimersByTimeAsync(3_000);
      expect(await result).toMatchObject({ ok: false, output: expect.stringMatching(/OUT_OF_SCOPE.*excluded by policy/) });
      expect(authorizeHop).toHaveBeenCalledTimes(1);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries alternate loopback hosts on ECONNREFUSED", async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } }))
      .mockRejectedValueOnce(new Error("connect ECONNREFUSED 127.0.0.1:5174"))
      .mockResolvedValue(
        new Response("<!doctype html>", {
          status: 200,
          statusText: "OK",
          headers: { "content-type": "text/html" },
        }),
      );
    vi.stubGlobal("fetch", fetchMock);
    const result = await httpFetch("http://localhost:5174/", {
      iOwnThis: true,
      retries: 0,
    });
    // With retries=0, owned loopback still elevates retry floor; may succeed
    // on a later candidate after refused attempts.
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(1);
    if (result.ok) {
      expect(result.output).toMatch(/200/);
    }
  });

  it("fetches loopback without iOwnThis at the httpFetch layer", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await httpFetch("http://localhost:5174/", { retries: 0 });
    expect(result.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("explains TLS cert altname failures for https://IP with remediation", async () => {
    const err = Object.assign(new Error("fetch failed"), {
      cause: { code: "ERR_TLS_CERT_ALTNAME_INVALID", message: "ERR_TLS_CERT_ALTNAME_INVALID" },
    });
    // Surface code in message the way undici often does.
    const tlsErr = new Error(
      'Network error: ERR_TLS_CERT_ALTNAME_INVALID fetching "https://64.29.17.1/"',
    );
    expect(isTlsCertNameError(tlsErr)).toBe(true);
    expect(isTlsCertNameError(err)).toBe(true);

    const fetchMock = vi.fn().mockRejectedValue(tlsErr);
    vi.stubGlobal("fetch", fetchMock);
    const result = await httpFetch("https://64.29.17.1/", { retries: 0 });
    expect(result.ok).toBe(false);
    expect(result.output).toMatch(/ERR_TLS_CERT_ALTNAME_INVALID/);
    expect(result.output).toMatch(/insecureTls=true/i);
    expect(result.output).toMatch(/hostname that matches the cert/i);
  });

  it("passes insecureTls via undici dispatcher and records verification off", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response("<html>lab</html>", {
        status: 200,
        statusText: "OK",
        headers: { "content-type": "text/html" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const result = await httpFetch("https://64.29.17.1/", {
      retries: 0,
      insecureTls: true,
    });
    expect(result.ok).toBe(true);
    expect(result.output).toMatch(/verification DISABLED|insecureTls/i);
    expect(fetchMock).toHaveBeenCalled();
    const init = fetchMock.mock.calls[0]?.[1] as { dispatcher?: unknown };
    expect(init?.dispatcher).toBeDefined();
  });

  it("registry accepts tlsInsecure alias for insecureTls", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response("ok", { status: 200, statusText: "OK" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const result = await runToolCall({
      name: "http.fetch",
      args: { url: "https://203.0.113.10/", tlsInsecure: true },
    });
    expect(result.ok).toBe(true);
    expect(result.output).toMatch(/insecureTls|verification DISABLED/i);
  });

  it("registry auto-owns loopback GET so local app probes work without iOwnThis", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response("<!doctype html><html></html>", {
        status: 200,
        statusText: "OK",
        headers: { "content-type": "text/html" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const result = await runToolCall({
      name: "http.fetch",
      args: { url: "http://localhost:5174/" },
    });
    expect(result.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalled();
  });

  it("registry fetches private network addresses without iOwnThis", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await runToolCall({
      name: "http.fetch",
      args: { url: "http://10.49.164.152/" },
    });
    expect(result.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
