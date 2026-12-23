import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AntigravityAuthError,
  ANTIGRAVITY_API_BASE_URL,
  ANTIGRAVITY_LOGIN_CLIENT_ID,
  ANTIGRAVITY_LOGIN_CLIENT_SECRET,
  ANTIGRAVITY_REFRESH_CLIENT_ID,
  ANTIGRAVITY_REFRESH_CLIENT_SECRET,
  ANTIGRAVITY_OAUTH_MANUAL_REDIRECT_URI,
  ANTIGRAVITY_OAUTH_REFRESH_SCOPE,
  antigravityCodeFromInput,
  antigravityEmailFromIdToken,
  antigravityEmailFromUpgradeUri,
  antigravityTokenFilePath,
  antigravityUnifiedTokenFilePath,
  exchangeAntigravityAuthorizationCode,
  fetchAntigravityUserInfo,
  parseAntigravityExpiry,
  readAntigravityCliToken,
  refreshAntigravityToken,
  resetAntigravityRefreshClientCache,
} from "../src/llm/antigravity/antigravity-oauth.js";
import {
  antigravityCredentialMetadata,
  importFreshAntigravityCliCredential,
  isAntigravityAuthFailure,
  withAntigravityCredential,
} from "../src/llm/antigravity/antigravity-auth.js";
import {
  exchangeAntigravityLoginCode,
  startAntigravityBrowserLogin,
  startAntigravityManualLogin,
} from "../src/llm/antigravity/antigravity-login.js";
import { authAntigravity } from "../src/commands/antigravity.js";
import { appendProviderKey, getProviderKeys, unsetProviderSecret } from "../src/store/keys.js";
import { ProviderError } from "../src/llm/http.js";

const keyring = vi.hoisted(() => ({
  readSecret: vi.fn(async (): Promise<string | undefined> => undefined),
}));

vi.mock("../src/llm/antigravity/antigravity-keyring.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/llm/antigravity/antigravity-keyring.js")>()),
  readAntigravityKeyringSecret: keyring.readSecret,
}));

const REAL_FETCH = globalThis.fetch;
const REFRESH_SCOPE_PARAM = new URLSearchParams({
  scope: ANTIGRAVITY_OAUTH_REFRESH_SCOPE,
}).toString();

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function jwtWithEmail(email: string): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ email, email_verified: true })).toString("base64url");
  return `${header}.${payload}.signature`;
}

function writeAgyToken(token: Record<string, unknown>, root: Record<string, unknown> = {}): string {
  const path = join(mkdtempSync(join(tmpdir(), "agy-token-")), "antigravity-oauth-token");
  writeFileSync(
    path,
    JSON.stringify({ token, auth_method: "consumer", ...root }),
    "utf8",
  );
  return path;
}

function writeHomeAgyToken(token: Record<string, unknown>, root: Record<string, unknown> = {}): void {
  const path = antigravityTokenFilePath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ token, auth_method: "consumer", ...root }), "utf8");
}

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  keyring.readSecret.mockReset();
  keyring.readSecret.mockResolvedValue(undefined);
  rmSync(antigravityTokenFilePath(), { force: true });
  rmSync(antigravityUnifiedTokenFilePath(), { force: true });
  await unsetProviderSecret("antigravity");
});

describe("antigravity agy token file", () => {
  it("reads the agy token file with expiry, refresh token and email", async () => {
    const path = writeAgyToken(
      {
        access_token: "ya29.access",
        refresh_token: "1//refresh",
        expiry: "2026-12-22T16:34:56.123456789+05:30",
        expires_in: 3599,
      },
      { id_token_email: "user@example.com" },
    );
    const token = await readAntigravityCliToken(path);
    expect(token).toEqual({
      accessToken: "ya29.access",
      refreshToken: "1//refresh",
      expiresAt: Date.parse("2026-12-22T16:34:56.123+05:30"),
      email: "user@example.com",
      authMethod: "consumer",
    });
  });

  it("falls back to id_token email and ignores relative expires_in", async () => {
    const path = writeAgyToken({
      access_token: "ya29.access",
      expires_in: 3599,
      id_token: jwtWithEmail("fallback@example.com"),
    });
    const token = await readAntigravityCliToken(path);
    expect(token.email).toBe("fallback@example.com");
    expect(token.expiresAt).toBeUndefined();
    expect(token.authMethod).toBe("consumer");
  });

  it("explains how to sign in when the agy token file is missing or broken", async () => {
    await expect(readAntigravityCliToken("/nonexistent/antigravity-oauth-token")).rejects.toThrow(
      /Run `agy login` first/,
    );
    const dir = mkdtempSync(join(tmpdir(), "agy-broken-"));
    const invalidJson = join(dir, "antigravity-oauth-token");
    writeFileSync(invalidJson, "{not json", "utf8");
    await expect(readAntigravityCliToken(invalidJson)).rejects.toThrow(/not valid JSON/);
    const missingToken = join(dir, "empty");
    writeFileSync(missingToken, JSON.stringify({ token: { refresh_token: "x" } }), "utf8");
    await expect(readAntigravityCliToken(missingToken)).rejects.toThrow(/has no access token/);
  });

  it("parses expiry values and id_token emails", () => {
    expect(parseAntigravityExpiry("2026-12-22T16:34:56.123456789Z")).toBe(
      Date.parse("2026-12-22T16:34:56.123Z"),
    );
    expect(parseAntigravityExpiry(1767225600)).toBe(1767225600000);
    expect(parseAntigravityExpiry("not-a-date")).toBeUndefined();
    expect(antigravityEmailFromIdToken(jwtWithEmail("a@b.co"))).toBe("a@b.co");
    expect(antigravityEmailFromIdToken(jwtWithEmail("not-an-email"))).toBeUndefined();
    expect(antigravityEmailFromIdToken("garbage")).toBeUndefined();
    expect(
      antigravityEmailFromUpgradeUri(
        "https://accounts.google.com/AccountChooser?Email=mentoshi007%40gmail.com&continue=https%3A%2F%2Fone.google.com%2Fai",
      ),
    ).toBe("mentoshi007@gmail.com");
    expect(
      antigravityEmailFromUpgradeUri(
        "https://accounts.google.com/AccountChooser?email=bad%20email",
      ),
    ).toBeUndefined();
    expect(antigravityEmailFromUpgradeUri("https://codeassist.google.com/upgrade")).toBeUndefined();
    expect(antigravityEmailFromUpgradeUri("not a url")).toBeUndefined();
  });

  it("imports a fresh agy login and refreshes an expiring one like agy", async () => {
    writeHomeAgyToken({
      access_token: "ya29.valid",
      refresh_token: "refresh-valid",
      expiry: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(await importFreshAntigravityCliCredential()).toMatchObject({
      accessToken: "ya29.valid",
      refreshToken: "refresh-valid",
    });
    expect(fetchMock).not.toHaveBeenCalled();

    writeHomeAgyToken({
      access_token: "ya29.expired",
      refresh_token: "refresh-expired",
      expiry: new Date(Date.now() - 1000).toISOString(),
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          access_token: "ya29.fresh",
          expires_in: 3599,
          token_type: "Bearer",
          id_token: jwtWithEmail("refreshed@example.com"),
        }),
      ),
    );
    expect(await importFreshAntigravityCliCredential()).toMatchObject({
      accessToken: "ya29.fresh",
      refreshToken: "refresh-expired",
      email: "refreshed@example.com",
    });
  });
});

describe("antigravity agy keyring", () => {
  it("imports the unified token from the OS keyring before the token file", async () => {
    writeHomeAgyToken({
      access_token: "ya29.file-token",
      refresh_token: "refresh-file",
      expiry: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });
    const stored = {
      token: {
        access_token: "ya29.keyring-token",
        refresh_token: "refresh-keyring",
        expiry: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
      },
      auth_method: "consumer",
      unified: true,
      id_token_email: "keyring@example.com",
    };
    keyring.readSecret.mockResolvedValueOnce(
      `go-keyring-base64:${Buffer.from(JSON.stringify(stored)).toString("base64")}`,
    );
    const token = await importFreshAntigravityCliCredential();
    expect(token).toMatchObject({
      accessToken: "ya29.keyring-token",
      refreshToken: "refresh-keyring",
      email: "keyring@example.com",
    });
  });

  it("falls back to the agy token file when the keyring is unavailable", async () => {
    writeHomeAgyToken({
      access_token: "ya29.file-token",
      refresh_token: "refresh-file",
      expiry: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });
    const token = await importFreshAntigravityCliCredential();
    expect(token).toMatchObject({
      accessToken: "ya29.file-token",
      refreshToken: "refresh-file",
    });
  });

  it("reads the unified agy token file when the primary file is absent", async () => {
    const path = antigravityUnifiedTokenFilePath();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      JSON.stringify({
        token: {
          access_token: "ya29.unified-file",
          refresh_token: "refresh-unified",
          expiry: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        },
        auth_method: "consumer",
        unified: true,
      }),
      "utf8",
    );
    const token = await importFreshAntigravityCliCredential();
    expect(token).toMatchObject({
      accessToken: "ya29.unified-file",
      refreshToken: "refresh-unified",
    });
  });
});

describe("antigravity OAuth wire", () => {
  it("refreshes with the agy login client and sorted form body", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        access_token: "ya29.refreshed",
        expires_in: 3599,
        scope: "openid https://www.googleapis.com/auth/userinfo.email",
        token_type: "Bearer",
        id_token: jwtWithEmail("refresh@example.com"),
      }),
    );
    const tokens = await refreshAntigravityToken("refresh-token-1", {
      fetcher: fetchMock as unknown as typeof fetch,
    });
    expect(tokens).toMatchObject({
      accessToken: "ya29.refreshed",
      expiresIn: 3599,
      email: "refresh@example.com",
      scope: "openid https://www.googleapis.com/auth/userinfo.email",
    });
    expect(tokens.expiresAt).toBeGreaterThan(Date.now());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://oauth2.googleapis.com/token");
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": "Go-http-client/1.1",
    });
    expect(init.body).toBe(
      `client_id=${ANTIGRAVITY_LOGIN_CLIENT_ID}&client_secret=${ANTIGRAVITY_LOGIN_CLIENT_SECRET}&grant_type=refresh_token&refresh_token=refresh-token-1&${REFRESH_SCOPE_PARAM}`,
    );
  });

  it("exchanges an authorization code with the agy login client", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ access_token: "ya29.exchanged", expires_in: 3599 }));
    const tokens = await exchangeAntigravityAuthorizationCode({
      code: "code-1",
      codeVerifier: "verifier-1",
      redirectUri: ANTIGRAVITY_OAUTH_MANUAL_REDIRECT_URI,
      fetcher: fetchMock as unknown as typeof fetch,
    });
    expect(tokens.accessToken).toBe("ya29.exchanged");
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    expect(init.body).toBe(
      `client_id=${ANTIGRAVITY_LOGIN_CLIENT_ID}&client_secret=${ANTIGRAVITY_LOGIN_CLIENT_SECRET}&code=code-1&code_verifier=verifier-1&grant_type=authorization_code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&scope=openid+https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fuserinfo.email`,
    );
  });

  it("falls back to the legacy refresh client when the login client rejects the token", async () => {
    resetAntigravityRefreshClientCache();
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse({ error: "unauthorized_client", error_description: "Unauthorized" }, 401);
      }
      return jsonResponse({ access_token: "ya29.legacy-refreshed", expires_in: 3599 });
    });
    const tokens = await refreshAntigravityToken("legacy-refresh-token", {
      fetcher: fetchMock as unknown as typeof fetch,
    });
    expect(tokens.accessToken).toBe("ya29.legacy-refreshed");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((fetchMock.mock.calls[0]![1] as RequestInit).body).toBe(
      `client_id=${ANTIGRAVITY_LOGIN_CLIENT_ID}&client_secret=${ANTIGRAVITY_LOGIN_CLIENT_SECRET}&grant_type=refresh_token&refresh_token=legacy-refresh-token&${REFRESH_SCOPE_PARAM}`,
    );
    expect((fetchMock.mock.calls[1]![1] as RequestInit).body).toBe(
      `client_id=${ANTIGRAVITY_REFRESH_CLIENT_ID}&client_secret=${ANTIGRAVITY_REFRESH_CLIENT_SECRET}&grant_type=refresh_token&refresh_token=legacy-refresh-token&${REFRESH_SCOPE_PARAM}`,
    );
    fetchMock.mockClear();
    await refreshAntigravityToken("legacy-refresh-token", {
      fetcher: fetchMock as unknown as typeof fetch,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((fetchMock.mock.calls[0]![1] as RequestInit).body).toContain(
      `client_id=${ANTIGRAVITY_REFRESH_CLIENT_ID}`,
    );
    resetAntigravityRefreshClientCache();
  });

  it("treats insufficient-scope 403 responses as auth failures", () => {
    expect(
      isAntigravityAuthFailure(
        new ProviderError("Request had insufficient authentication scopes.", 403),
      ),
    ).toBe(true);
    expect(isAntigravityAuthFailure(new ProviderError("Forbidden", 403))).toBe(false);
  });

  it("reports OAuth failures with status and provider error details", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ error: "invalid_grant", error_description: "Bad Request" }, 400),
    );
    await expect(
      refreshAntigravityToken("bad-refresh", { fetcher: fetchMock as unknown as typeof fetch }),
    ).rejects.toMatchObject({
      name: "AntigravityAuthError",
      status: 400,
      message: expect.stringContaining("invalid_grant: Bad Request"),
    });
  });

  it("fetches the signed-in Google profile with the Go default user agent", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        id: "109728418896572257585",
        email: "profile@example.com",
        name: "Profile User",
      }),
    );
    const info = await fetchAntigravityUserInfo("ya29.access", {
      fetcher: fetchMock as unknown as typeof fetch,
    });
    expect(info).toEqual({
      id: "109728418896572257585",
      email: "profile@example.com",
      name: "Profile User",
    });
    expect(String(fetchMock.mock.calls[0]![0])).toBe(
      "https://www.googleapis.com/oauth2/v2/userinfo",
    );
    expect((fetchMock.mock.calls[0]![1] as RequestInit).headers).toEqual({
      Authorization: "Bearer ya29.access",
      "User-Agent": "Go-http-client/1.1",
    });
  });

  it("extracts authorization codes from raw codes, queries and callback URLs", () => {
    expect(antigravityCodeFromInput("raw-code")).toBe("raw-code");
    expect(antigravityCodeFromInput("https://antigravity.google/oauth-callback?code=abc&state=xyz")).toBe("abc");
    expect(antigravityCodeFromInput("code=def&state=xyz")).toBe("def");
    expect(antigravityCodeFromInput("   ")).toBeUndefined();
  });
});

describe("antigravity interactive login", () => {
  it("completes the browser loopback flow on /auth/callback", async () => {
    const exchangeBodies: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const headers = init?.headers as Record<string, string>;
        if (url === "https://www.googleapis.com/oauth2/v2/userinfo") {
          expect(headers.Authorization).toBe("Bearer ya29.browser");
          return jsonResponse({ email: "browser@example.com" });
        }
        exchangeBodies.push(String(init?.body));
        return jsonResponse({ access_token: "ya29.browser", expires_in: 3599, token_type: "Bearer" });
      }),
    );

    let seenAuthUrl = "";
    const tokens = await startAntigravityBrowserLogin({
      timeoutMs: 5000,
      onAuthorizationUrl: (url) => {
        seenAuthUrl = url;
      },
      openBrowser: async (url) => {
        const parsed = new URL(url);
        const redirectUri = parsed.searchParams.get("redirect_uri")!;
        const state = parsed.searchParams.get("state")!;
        expect(redirectUri).toMatch(/^http:\/\/localhost:\d+\/auth\/callback$/);
        expect(parsed.searchParams.get("code_challenge_method")).toBe("S256");
        expect(parsed.searchParams.get("scope")).toBe(
          "https://www.googleapis.com/auth/flexible-api",
        );
        const callback = `${redirectUri}?code=browser-code&state=${encodeURIComponent(state)}`;
        const response = await REAL_FETCH(callback);
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
        expect(await response.text()).toBe(
          "Sign-in complete. You can close this tab and return to your terminal.",
        );
      },
    });

    expect(seenAuthUrl).toContain("https://accounts.google.com/o/oauth2/auth?");
    expect(tokens).toMatchObject({
      accessToken: "ya29.browser",
      expiresIn: 3599,
      email: "browser@example.com",
    });
    expect(exchangeBodies).toHaveLength(1);
    const body = new URLSearchParams(exchangeBodies[0]);
    expect(body.get("code")).toBe("browser-code");
    expect(body.get("grant_type")).toBe("authorization_code");
    expect(body.get("code_verifier")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(body.get("redirect_uri")).toMatch(/^http:\/\/localhost:\d+\/auth\/callback$/);
    expect(body.get("client_id")).toBe(ANTIGRAVITY_LOGIN_CLIENT_ID);
  });

  it("answers browser callbacks with agy's plain-text pages", async () => {
    const cases = [
      {
        query: () => "code=x&state=wrong",
        status: 400,
        body: "Invalid or missing state parameter.",
        error: /state did not match/,
      },
      {
        query: (state: string) => `state=${encodeURIComponent(state)}`,
        status: 400,
        body: "Missing authorization code.",
        error: /no authorization code/,
      },
      {
        query: (state: string) =>
          `error=access_denied&state=${encodeURIComponent(state)}`,
        status: 200,
        body: "Sign-in was not completed. You can close this tab.",
        error: /access_denied/,
      },
    ];
    for (const testCase of cases) {
      const login = startAntigravityBrowserLogin({
        timeoutMs: 5000,
        openBrowser: async (url) => {
          const parsed = new URL(url);
          const redirectUri = parsed.searchParams.get("redirect_uri")!;
          const state = parsed.searchParams.get("state")!;
          const response = await REAL_FETCH(
            `${redirectUri}?${testCase.query(state)}`,
          );
          expect(response.status).toBe(testCase.status);
          expect(response.headers.get("content-type")).toBe(
            "text/plain; charset=utf-8",
          );
          expect(await response.text()).toBe(testCase.body);
        },
      });
      await expect(login).rejects.toThrow(testCase.error);
    }
  });

  it("builds a manual login URL for the antigravity.google callback", () => {
    const pending = startAntigravityManualLogin();
    const parsed = new URL(pending.url);
    expect(parsed.origin + parsed.pathname).toBe("https://accounts.google.com/o/oauth2/auth");
    expect(parsed.searchParams.get("redirect_uri")).toBe(ANTIGRAVITY_OAUTH_MANUAL_REDIRECT_URI);
    expect(parsed.searchParams.get("state")).toBe(pending.state);
    expect(parsed.searchParams.get("code_challenge_method")).toBe("S256");
    expect(pending.codeVerifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("exchanges a pasted callback URL in the manual flow", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === "https://www.googleapis.com/oauth2/v2/userinfo") {
        return jsonResponse({ email: "manual@example.com" });
      }
      return jsonResponse({ access_token: "ya29.manual", expires_in: 3599 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const pending = startAntigravityManualLogin();
    const tokens = await exchangeAntigravityLoginCode({
      input: `${pending.redirectUri}?code=manual-code&state=${pending.state}`,
      codeVerifier: pending.codeVerifier,
      redirectUri: pending.redirectUri,
    });
    expect(tokens).toMatchObject({
      accessToken: "ya29.manual",
      email: "manual@example.com",
    });
    const tokenCall = fetchMock.mock.calls.find(
      ([url]) => url === "https://oauth2.googleapis.com/token",
    )!;
    expect(new URLSearchParams(String((tokenCall[1] as RequestInit).body)).get("code")).toBe(
      "manual-code",
    );
  });
});

describe("antigravity credential refresh", () => {
  it("refreshes an expiring token before the request and persists it", async () => {
    const oldToken = "ya29.old-token-000000000000001";
    const freshToken = "ya29.fresh-token-000000000001";
    await appendProviderKey("antigravity", oldToken, {
      refreshToken: "refresh-old",
      expiresAt: Date.now() + 60_000,
    });
    const fetchMock = vi.fn(async () =>
      jsonResponse({ access_token: freshToken, expires_in: 3599, token_type: "Bearer" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const statuses: string[] = [];
    const seen = await withAntigravityCredential(
      { apiKey: oldToken },
      async (credential) => credential.accessToken,
      (status) => statuses.push(status),
    );
    expect(seen).toBe(freshToken);
    expect(statuses).toEqual([
      "ℹ Antigravity token expiring — refreshing",
      "ℹ Antigravity token refreshed",
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const stored = await getProviderKeys("antigravity");
    expect(stored.keys[0]).toMatchObject({
      value: freshToken,
      refreshToken: "refresh-old",
    });
    expect(stored.keys[0]!.expiresAt).toBeGreaterThan(Date.now());
  });

  it("refreshes and retries once when the API rejects the token", async () => {
    const oldToken = "ya29.old-token-000000000000002";
    const freshToken = "ya29.fresh-token-000000000002";
    await appendProviderKey("antigravity", oldToken, {
      refreshToken: "refresh-old-2",
      expiresAt: Date.now() + 60 * 60 * 1000,
    });
    const fetchMock = vi.fn(async () =>
      jsonResponse({ access_token: freshToken, expires_in: 3599, token_type: "Bearer" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const attempts: string[] = [];
    const result = await withAntigravityCredential(
      { apiKey: oldToken },
      async (credential) => {
        attempts.push(credential.accessToken);
        if (credential.accessToken === oldToken) {
          throw new ProviderError("rejected", 401);
        }
        return "ok";
      },
    );
    expect(result).toBe("ok");
    expect(attempts).toEqual([oldToken, freshToken]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not refresh or retry when canRetry reports emitted output", async () => {
    const oldToken = "ya29.old-token-000000000000003";
    await appendProviderKey("antigravity", oldToken, {
      refreshToken: "refresh-old-3",
      expiresAt: Date.now() + 60 * 60 * 1000,
    });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const attempts: string[] = [];
    await expect(
      withAntigravityCredential(
        { apiKey: oldToken },
        async (credential) => {
          attempts.push(credential.accessToken);
          throw new ProviderError("rejected", 401);
        },
        undefined,
        () => false,
      ),
    ).rejects.toMatchObject({ status: 401 });
    expect(attempts).toEqual([oldToken]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects an expired token without a refresh token and a missing token", async () => {
    await expect(
      withAntigravityCredential(
        { apiKey: "ya29.expired-token-0000000004", expiresAt: Date.now() - 1000 },
        async () => "never",
      ),
    ).rejects.toMatchObject({
      status: 401,
      message: expect.stringContaining("clai auth antigravity"),
    });
    await expect(
      withAntigravityCredential({ apiKey: "" }, async () => "never"),
    ).rejects.toThrow(/Run `clai auth antigravity`/);
  });

  it("derives metadata for key storage", () => {
    expect(antigravityCredentialMetadata({ refreshToken: "r", expiresAt: 123 })).toEqual({
      refreshToken: "r",
      expiresAt: 123,
    });
    expect(
      antigravityCredentialMetadata({
        refreshToken: "r",
        expiresAt: 123,
        authMethod: " business ",
      }),
    ).toEqual({
      refreshToken: "r",
      expiresAt: 123,
      authMethod: "business",
    });
    expect(antigravityCredentialMetadata({})).toEqual({});
  });

  it("preserves a non-default auth method from the stored slot through refresh", async () => {
    const oldToken = "ya29.business-token-000000001";
    const freshToken = "ya29.business-fresh-00000001";
    await appendProviderKey("antigravity", oldToken, {
      refreshToken: "refresh-business",
      expiresAt: Date.now() + 60_000,
      authMethod: "business",
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({ access_token: freshToken, expires_in: 3599, token_type: "Bearer" }),
      ),
    );
    let seenMethod: string | undefined;
    await withAntigravityCredential({ apiKey: oldToken }, async (credential) => {
      seenMethod = credential.authMethod;
      return credential.accessToken;
    });
    expect(seenMethod).toBe("business");
    const stored = await getProviderKeys("antigravity");
    expect(stored.keys[0]).toMatchObject({
      value: freshToken,
      refreshToken: "refresh-business",
      authMethod: "business",
    });
  });

  it("prefers an explicit auth method over slot metadata", async () => {
    const token = "ya29.explicit-method-000000001";
    await appendProviderKey("antigravity", token, { authMethod: "business" });
    let seenMethod: string | undefined;
    await withAntigravityCredential(
      { apiKey: token, authMethod: "consumer" },
      async (credential) => {
        seenMethod = credential.authMethod;
        return credential.accessToken;
      },
    );
    expect(seenMethod).toBe("consumer");
  });
});

describe("clai auth antigravity --import", () => {
  it("imports the agy sign-in into clai after verifying loadCodeAssist", async () => {
    writeHomeAgyToken({
      access_token: "ya29.command-import-token-00001",
      refresh_token: "refresh-command",
      expiry: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        return jsonResponse({ cloudaicompanionProject: "aicode-consumers" });
      }),
    );
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await authAntigravity("antigravity", { import: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${ANTIGRAVITY_API_BASE_URL}/v1internal:loadCodeAssist`);
    const stored = await getProviderKeys("antigravity");
    expect(stored.keys[0]).toMatchObject({
      value: "ya29.command-import-token-00001",
      refreshToken: "refresh-command",
    });
    expect(stored.keys[0]!.expiresAt).toBeGreaterThan(Date.now());
    expect(log.mock.calls.map(([line]) => String(line)).join("\n")).toContain(
      "authenticated Google Antigravity",
    );
  });

  it("reuses the existing account slot when re-importing the same Google account", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ cloudaicompanionProject: "aicode-consumers" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "log").mockImplementation(() => {});
    writeHomeAgyToken({
      access_token: "ya29.first-import-token-000001",
      refresh_token: "refresh-same-account",
      expiry: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });
    await authAntigravity("antigravity", { import: true });
    writeHomeAgyToken({
      access_token: "ya29.second-import-token-0001",
      refresh_token: "refresh-same-account",
      expiry: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });
    await authAntigravity("antigravity", { import: true });
    const stored = await getProviderKeys("antigravity");
    expect(stored.keys).toHaveLength(1);
    expect(stored.keys[0]).toMatchObject({
      value: "ya29.second-import-token-0001",
      refreshToken: "refresh-same-account",
    });

    writeHomeAgyToken({
      access_token: "ya29.other-account-token-00001",
      refresh_token: "refresh-other-account",
      expiry: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });
    await authAntigravity("antigravity", { import: true });
    const twoAccounts = await getProviderKeys("antigravity");
    expect(twoAccounts.keys).toHaveLength(2);
    expect(twoAccounts.keys.map((key) => key.refreshToken)).toEqual([
      "refresh-same-account",
      "refresh-other-account",
    ]);
  });

  it("refuses non-antigravity providers", async () => {
    await expect(authAntigravity("openai", { import: true })).rejects.toThrow(
      /only supported for the antigravity provider/,
    );
  });

  it("fails with exit code 5 when no agy login exists", async () => {
    const previous = process.exitCode;
    await expect(authAntigravity("antigravity", { import: true })).rejects.toThrow(
      /No agy CLI sign-in found/,
    );
    expect(process.exitCode).toBe(5);
    process.exitCode = previous;
  });

  it("carries the status on AntigravityAuthError", () => {
    expect(new AntigravityAuthError("x", 401).status).toBe(401);
  });
});
