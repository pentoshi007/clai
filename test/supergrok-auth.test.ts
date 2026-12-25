import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getProviderKeys, unsetProviderSecret } from "../src/store/keys.js";
import { ProviderError } from "../src/llm/http.js";
import type { ProviderAuth } from "../src/llm/provider.js";
import { saveSupergrokAccounts, storeSupergrokAccount } from "../src/llm/supergrok/supergrok-accounts.js";
import { decodeSupergrokCredential, encodeSupergrokCredential } from "../src/llm/supergrok/supergrok-credential.js";
import { canOpenSupergrokBrowser, signInToSupergrok, supergrokSignInOptions } from "../src/llm/supergrok/supergrok-login.js";
import { pollSupergrokDeviceAuth, startSupergrokDeviceAuth } from "../src/llm/supergrok/supergrok-oauth.js";
import { refreshSupergrokAccount, withSupergrokCredential } from "../src/llm/supergrok/supergrok-session.js";
import { callsTo, fixtureCredential, fixtureJwt, fixtureKey, stubXai } from "./helpers/supergrok-fixtures.js";

const waits = vi.hoisted(() => [] as number[]);

vi.mock("node:timers/promises", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:timers/promises")>(),
  setTimeout: async (milliseconds: number, _value: unknown, options?: { signal?: AbortSignal }) => {
    options?.signal?.throwIfAborted();
    waits.push(milliseconds);
    await new Promise((resolve) => setImmediate(resolve));
  },
}));

const DEVICE = "/oauth2/device/code";
const TOKEN = "/oauth2/token";
const grokHome = join(homedir(), ".grok");
const deviceResponse = () => Response.json({
  device_code: "device-secret",
  user_code: "ABCD-1234",
  verification_uri: "https://accounts.x.ai/oauth2/device",
  verification_uri_complete: "https://accounts.x.ai/oauth2/device?user_code=ABCD-1234",
  expires_in: 1800,
  interval: 5,
});
const oauthError = (error: string, status = 400) => Response.json({ error }, { status });
const tokens = (account: string, generation: number) => Response.json({
  access_token: `access-${account}-${generation}`,
  refresh_token: `refresh-${account}-${generation}`,
  expires_in: 3600,
});

function handlers(signal = new AbortController().signal) {
  return { signal, showPrompt: vi.fn(), openBrowser: vi.fn(async () => {}), browserFailed: vi.fn() };
}

beforeEach(async () => {
  waits.length = 0;
  await unsetProviderSecret("supergrok");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(grokHome, { recursive: true, force: true });
});

describe("Grok subscription sign-in", () => {
  it("completes the device flow, honouring pending and slow_down responses", async () => {
    const calls = stubXai({
      [DEVICE]: deviceResponse(),
      [TOKEN]: [oauthError("authorization_pending"), oauthError("slow_down"), Response.json({
        access_token: fixtureJwt({ sub: "user-1", exp: 2_000_000_000 }),
        refresh_token: "refresh-user-1",
        id_token: fixtureJwt({ email: "person@test.invalid" }),
      })],
    });
    const sink = handlers();
    const credential = await signInToSupergrok("headless", sink);

    expect(credential).toMatchObject({ accountId: "user-1", email: "person@test.invalid", refreshToken: "refresh-user-1", expiresAt: 2_000_000_000_000 });
    expect(waits).toEqual([5_000, 5_000, 10_000]);
    expect(sink.showPrompt).toHaveBeenCalledWith(expect.objectContaining({ url: "https://accounts.x.ai/oauth2/device?user_code=ABCD-1234", userCode: "ABCD-1234", expiresInMinutes: 30 }));
    expect(sink.openBrowser).not.toHaveBeenCalled();
    const form = new URLSearchParams(callsTo(calls, DEVICE)[0]!.text);
    expect(form.get("client_id")).toBe("b1a00492-073a-47ea-816f-4c329264a828");
    expect(form.get("scope")?.split(" ")).toEqual(expect.arrayContaining(["offline_access", "grok-cli:access", "api:access"]));
    expect(new URLSearchParams(callsTo(calls, TOKEN)[0]!.text).get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:device_code");
  });

  it("keeps polling when the browser cannot open or the network drops", async () => {
    stubXai({
      [DEVICE]: deviceResponse(),
      [TOKEN]: [() => { throw new TypeError("offline"); }, new Response("bad gateway", { status: 502 }), tokens("user-1", 1)],
      "/oauth2/userinfo": Response.json({ sub: "user-1", email: "looked-up@test.invalid" }),
    });
    const sink = handlers();
    sink.openBrowser.mockRejectedValueOnce(new Error("no browser"));
    expect(await signInToSupergrok("browser", sink)).toMatchObject({ accountId: "user-1", email: "looked-up@test.invalid" });
    expect(sink.browserFailed).toHaveBeenCalledOnce();
  });

  it.each([["access_denied", /denied/], ["expired_token", /expired/], ["invalid_client", /invalid_client/]])("stops on %s", async (code, message) => {
    stubXai({ [DEVICE]: deviceResponse(), [TOKEN]: () => oauthError(code) });
    await expect(signInToSupergrok("headless", handlers())).rejects.toThrow(message);
    expect(waits).toHaveLength(1);
  });

  it("stops polling once cancelled", async () => {
    const controller = new AbortController();
    const calls = stubXai({ [DEVICE]: deviceResponse(), [TOKEN]: () => { controller.abort(); return oauthError("authorization_pending"); } });
    const start = await startSupergrokDeviceAuth();
    await expect(pollSupergrokDeviceAuth(start, { signal: controller.signal })).rejects.toThrow();
    expect(callsTo(calls, TOKEN)).toHaveLength(1);
  });

  it("refuses sign-in links outside xAI", async () => {
    stubXai({ [DEVICE]: Response.json({ device_code: "d", user_code: "A-1", verification_uri: "https://x.ai.evil.invalid/device" }) });
    await expect(startSupergrokDeviceAuth()).rejects.toThrow(/invalid device authorization/);
  });

  it("offers the headless method first over SSH and the browser first on a desktop", () => {
    expect(canOpenSupergrokBrowser({ SSH_CONNECTION: "1", DISPLAY: ":0" }, "linux")).toBe(false);
    expect(canOpenSupergrokBrowser({ SSH_TTY: "/dev/pts/0" }, "darwin")).toBe(false);
    expect(canOpenSupergrokBrowser({}, "linux")).toBe(false);
    expect(canOpenSupergrokBrowser({ WAYLAND_DISPLAY: "wayland-0" }, "linux")).toBe(true);
    expect(canOpenSupergrokBrowser({}, "win32")).toBe(true);
    expect(supergrokSignInOptions(false).map(({ value }) => value)).toEqual(["headless", "browser", "import"]);
    expect(supergrokSignInOptions(true).map(({ value }) => value)).toEqual(["browser", "headless", "import"]);
  });

  it("imports a Grok CLI session and ignores its API-key entries", async () => {
    mkdirSync(grokHome, { recursive: true });
    writeFileSync(join(grokHome, "auth.json"), JSON.stringify({
      "xai::api_key": { key: "xai-secret", auth_mode: "api_key" },
      "https://auth.x.ai::client": { key: "cli-access", refresh_token: "cli-refresh", user_id: "user-1", email: "cli@test.invalid", expires_at: "2099-01-01T00:00:00Z" },
    }));
    expect(await signInToSupergrok("import", handlers())).toMatchObject({ accessToken: "cli-access", refreshToken: "cli-refresh", accountId: "user-1", email: "cli@test.invalid" });
    rmSync(grokHome, { recursive: true });
    await expect(signInToSupergrok("import", handlers())).rejects.toThrow(/No Grok CLI sign-in/);
  });
});

describe("Grok subscription accounts", () => {
  it("keeps several accounts and updates the matching one on a repeat sign-in", async () => {
    await storeSupergrokAccount(fixtureCredential("one"));
    await storeSupergrokAccount(fixtureCredential("two"), true);
    await storeSupergrokAccount(fixtureCredential("one", { accessToken: "access-one-new" }));
    const stored = await getProviderKeys("supergrok");
    expect(stored.keys.map(({ value }) => decodeSupergrokCredential(value)?.accessToken)).toEqual(["access-one-new", "access-two-1"]);
    expect(stored.activeIndex).toBe(1);
  });

  it("reorders, disables and removes accounts", async () => {
    await storeSupergrokAccount(fixtureCredential("one"));
    await storeSupergrokAccount(fixtureCredential("two"));
    const { keys } = await getProviderKeys("supergrok");
    await saveSupergrokAccounts([{ slotId: keys[1]!.id, value: "" }, { slotId: keys[0]!.id, value: "", disabled: true }], 0);
    const saved = await getProviderKeys("supergrok");
    expect(saved.keys.map(({ id, disabled }) => [id, disabled === true])).toEqual([[keys[1]!.id, false], [keys[0]!.id, true]]);
    await saveSupergrokAccounts([], 0);
    expect((await getProviderKeys("supergrok")).keys).toEqual([]);
  });

  it("reads raw access tokens but rejects xAI API keys", () => {
    expect(decodeSupergrokCredential(fixtureJwt({ sub: "user-1", exp: 2_000_000_000 }))).toMatchObject({ accountId: "user-1" });
    expect(decodeSupergrokCredential("xai-abcdef")).toBeUndefined();
    expect(decodeSupergrokCredential("supergrok:broken")).toBeUndefined();
  });
});

describe("Grok subscription token refresh", () => {
  const expired = { expiresAt: Date.now() - 1_000 };

  it("refreshes an expired token once for concurrent requests and saves the rotation", async () => {
    await storeSupergrokAccount(fixtureCredential("one", expired));
    const value = (await getProviderKeys("supergrok")).keys[0]!.value;
    const calls = stubXai({ [TOKEN]: [tokens("one", 2)] });
    const auths: ProviderAuth[] = [{ apiKey: value }, { apiKey: value }, { apiKey: value }];
    const used = await Promise.all(auths.map((auth) => withSupergrokCredential(auth, async ({ accessToken }) => accessToken)));
    expect(used).toEqual(["access-one-2", "access-one-2", "access-one-2"]);
    expect(callsTo(calls, TOKEN)).toHaveLength(1);
    const saved = (await getProviderKeys("supergrok")).keys[0]!;
    expect(decodeSupergrokCredential(saved.value)).toMatchObject({ accessToken: "access-one-2", refreshToken: "refresh-one-2", email: "one@test.invalid" });
    expect(auths[0]!.apiKey).toBe(saved.value);
  });

  it("adopts a token another clai process already rotated instead of reusing a spent refresh token", async () => {
    const stale = fixtureKey("shared", expired);
    await storeSupergrokAccount(fixtureCredential("shared", { accessToken: "access-other-process", refreshToken: "refresh-other-process" }));
    const calls = stubXai({});
    expect(await withSupergrokCredential({ apiKey: stale }, async ({ accessToken }) => accessToken)).toBe("access-other-process");
    expect(callsTo(calls, TOKEN)).toHaveLength(0);
  });

  it("refreshes and retries once when xAI rejects a token early", async () => {
    await storeSupergrokAccount(fixtureCredential("one"));
    const { value } = (await getProviderKeys("supergrok")).keys[0]!;
    stubXai({ [TOKEN]: [tokens("one", 2)] });
    const seen: string[] = [];
    const result = await withSupergrokCredential({ apiKey: value }, async ({ accessToken }) => {
      seen.push(accessToken);
      if (accessToken === "access-one-1") throw new ProviderError("expired", 401);
      return "ok";
    });
    expect(result).toBe("ok");
    expect(seen).toEqual(["access-one-1", "access-one-2"]);
  });

  it("does not refresh for plan errors or after output has started", async () => {
    const calls = stubXai({});
    await expect(withSupergrokCredential({ apiKey: fixtureKey("one") }, async () => { throw new ProviderError("no access", 403); })).rejects.toMatchObject({ status: 403 });
    await expect(withSupergrokCredential({ apiKey: fixtureKey("one") }, async () => { throw new ProviderError("late", 401); }, () => false)).rejects.toMatchObject({ status: 401 });
    expect(calls).toHaveLength(0);
  });

  it("keeps using a still-valid token when a proactive refresh fails", async () => {
    stubXai({ [TOKEN]: new Response("down", { status: 503 }) });
    const nearExpiry = fixtureKey("one", { expiresAt: Date.now() + 60_000 });
    expect(await withSupergrokCredential({ apiKey: nearExpiry }, async ({ accessToken }) => accessToken)).toBe("access-one-1");
  });

  it("explains how to recover from revoked sessions and ineligible plans", async () => {
    stubXai({ [TOKEN]: [oauthError("invalid_grant"), oauthError("forbidden", 403)] });
    const auth = { apiKey: fixtureKey("revoked", expired) };
    await expect(withSupergrokCredential(auth, async () => "")).rejects.toThrow(/clai auth supergrok/);
    await expect(withSupergrokCredential(auth, async () => "")).rejects.toThrow(/plan is active/);
  });

  it("recovers from the Grok CLI session when it already rotated an imported token", async () => {
    mkdirSync(grokHome, { recursive: true });
    writeFileSync(join(grokHome, "auth.json"), JSON.stringify({
      "https://auth.x.ai::client": { key: "cli-fresh", refresh_token: "cli-refresh", user_id: "imported", expires_at: "2099-01-01T00:00:00Z" },
    }));
    stubXai({ [TOKEN]: oauthError("invalid_grant") });
    expect(await withSupergrokCredential({ apiKey: fixtureKey("imported", expired) }, async ({ accessToken }) => accessToken)).toBe("cli-fresh");
  });

  it("refreshes the selected account on request and sends its team principal", async () => {
    await storeSupergrokAccount(fixtureCredential("team-1", { principalType: "Team", principalId: "team-1" }));
    const calls = stubXai({ [TOKEN]: [tokens("team-1", 2)] });
    const slot = (await getProviderKeys("supergrok")).keys[0]!;
    expect((await refreshSupergrokAccount(slot.id)).accessToken).toBe("access-team-1-2");
    const form = new URLSearchParams(callsTo(calls, TOKEN)[0]!.text);
    expect([form.get("principal_type"), form.get("principal_id")]).toEqual(["Team", "team-1"]);
    expect((await getProviderKeys("supergrok")).keys[0]!.id).toBe(slot.id);
  });

  it("round-trips credentials without exposing tokens in plain text", () => {
    const credential = fixtureCredential("one");
    const encoded = encodeSupergrokCredential(credential);
    expect(encoded).not.toContain(credential.accessToken);
    expect(decodeSupergrokCredential(encoded)).toEqual({ ...credential, principalType: undefined, principalId: undefined });
  });
});
