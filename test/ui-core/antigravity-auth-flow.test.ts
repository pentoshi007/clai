import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCompositionRoot, type AppServices } from "../../src/ui-core/bootstrap/composition-root.js";
import { detectCapabilities } from "../../src/ui-core/bootstrap/capabilities.js";
import { attachCommandHandlers } from "../../src/ui-core/commands/command-handlers.js";
import { openLlmKeysEditor } from "../../src/ui-core/commands/key-commands.js";
import { getProvider } from "../../src/llm/router.js";
import type { ProviderKeySlot } from "../../src/store/keys.js";
import type { AntigravityOAuthTokens } from "../../src/llm/antigravity/antigravity-oauth.js";

const h = vi.hoisted(() => ({
  keys: [] as ProviderKeySlot[],
  activeIndex: 0,
  import: vi.fn(),
  store: vi.fn(),
  refresh: vi.fn(),
  start: vi.fn(),
  exchange: vi.fn(),
  manual: vi.fn(),
  browser: vi.fn(),
  append: vi.fn(),
  replace: vi.fn(),
  save: vi.fn(),
  reset: vi.fn(),
}));

vi.mock("../../src/llm/antigravity/antigravity-auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/llm/antigravity/antigravity-auth.js")>()),
  importFreshAntigravityCliCredential: h.import,
  storeAntigravityCredential: h.store,
  refreshAntigravityAccount: h.refresh,
}));

vi.mock("../../src/llm/antigravity/antigravity-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/llm/antigravity/antigravity-login.js")>()),
  startAntigravityBrowserLogin: h.start,
  exchangeAntigravityLoginCode: h.exchange,
  startAntigravityManualLogin: h.manual,
}));

vi.mock("../../src/mcp/auth/loopback.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/mcp/auth/loopback.js")>()),
  openSystemBrowser: h.browser,
}));

vi.mock("../../src/store/session-model.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/store/session-model.js")>()),
  saveSessionModel: vi.fn(async () => {}),
}));

vi.mock("../../src/store/keys.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/store/keys.js")>()),
  envValue: () => undefined,
  getProviderKeys: async () => ({
    keys: h.keys.map((key) => ({ ...key })),
    activeIndex: h.activeIndex,
    source: "fallback" as const,
  }),
  getProviderSecret: async () => ({ value: h.keys.find((key) => !key.disabled)?.value }),
  appendProviderKey: h.append,
  replaceProviderKey: h.replace,
  setProviderKeys: h.save,
  unsetProviderSecret: h.reset,
}));

const servicesInUse: AppServices[] = [];

function services(): AppServices {
  const result = createCompositionRoot({
    provider: "free",
    noHistory: true,
    persistence: {
      async saveSession() {},
      async loadPlan() {
        return undefined;
      },
      async savePlan() {},
      async deletePlan() {},
    },
    capabilities: detectCapabilities({
      env: {},
      stdoutIsTTY: true,
      stdinIsTTY: true,
      columns: 100,
      rows: 30,
    }),
  });
  attachCommandHandlers(result);
  servicesInUse.push(result);
  return result;
}

const T: AntigravityOAuthTokens = {
  accessToken: "ya29.antigravity-fixture-access-0001",
  refreshToken: "antigravity-fixture-refresh",
  expiresAt: 1_797_946_000_000,
  email: "fixture@example.com",
};

function addSlot(id: string, value: string, disabled = false): ProviderKeySlot {
  const slot: ProviderKeySlot = {
    id,
    value,
    createdAt: 1,
    refreshToken: "antigravity-fixture-refresh",
    expiresAt: Date.now() + 60 * 60 * 1000,
    disabled,
  };
  h.keys.push(slot);
  return slot;
}

async function waitOverlay(app: AppServices, kind: string): Promise<void> {
  await vi.waitFor(() => expect(app.overlay.getState().kind).toBe(kind));
}

function cancelOverlay(app: AppServices): void {
  if (!app.overlay.cancelBlockingPrompt()) app.overlay.close();
}

beforeEach(() => {
  h.keys = [];
  h.activeIndex = 0;
  for (const fn of Object.values(h)) {
    if (typeof fn === "function" && "mockReset" in fn) fn.mockReset();
  }
  for (const name of [
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "MIR_SOCKET",
    "SSH_TTY",
    "SSH_CONNECTION",
    "SSH_CLIENT",
    "CI",
    "CLAI_NO_BROWSER",
    "BROWSER",
    "DEBIAN_FRONTEND",
  ]) {
    vi.stubEnv(name, "");
  }
  vi.stubEnv("DISPLAY", ":1");
  h.import.mockResolvedValue({
    ...T,
    authMethod: "consumer",
  });
  h.store.mockImplementation(async (credential: AntigravityOAuthTokens) => {
    h.keys.push({
      id: `slot-${h.keys.length}`,
      value: credential.accessToken,
      createdAt: 2,
      ...(credential.refreshToken ? { refreshToken: credential.refreshToken } : {}),
      ...(credential.expiresAt !== undefined ? { expiresAt: credential.expiresAt } : {}),
    });
    return "fallback";
  });
  h.refresh.mockImplementation(async (slotId: string) => {
    const slot = h.keys.find((key) => key.id === slotId);
    const fresh = {
      accessToken: "ya29.antigravity-refreshed-000001",
      refreshToken: "antigravity-fixture-refresh",
      expiresAt: Date.now() + 60 * 60 * 1000,
      authMethod: "consumer",
    };
    if (slot) slot.value = fresh.accessToken;
    return fresh;
  });
  h.start.mockResolvedValue(T);
  h.exchange.mockResolvedValue(T);
  h.manual.mockReturnValue({
    url: "https://accounts.google.com/o/oauth2/auth?client_id=fixture",
    state: "fixture-state",
    codeVerifier: "fixture-verifier",
    redirectUri: "https://antigravity.google/oauth-callback",
  });
  h.browser.mockResolvedValue(undefined);
  h.save.mockImplementation(
    async (_provider: string, values: string[], active: number, disabled: string[] = []) => {
      h.keys = values.map((value) => ({
        ...(h.keys.find((key) => key.value === value) ?? { id: "new-slot", createdAt: 2 }),
        value,
        disabled: disabled.includes(value),
      }));
      h.activeIndex = active;
      return "fallback";
    },
  );
  h.reset.mockImplementation(async () => {
    h.keys = [];
  });
  vi.spyOn(getProvider("antigravity"), "listModels").mockResolvedValue([
    "gemini-helium-high",
    "gemini-helium-low",
  ]);
});

afterEach(() => {
  for (const app of servicesInUse.splice(0)) app.dispose();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("Antigravity shared UI sign-in", () => {
  it("offers import, browser and headless methods in environment order", async () => {
    const app = services();
    const result = openLlmKeysEditor(app, "antigravity");
    await waitOverlay(app, "keys-editor");
    app.overlay.answerKeys({ action: "pick", rows: [], activeIndex: 0 });
    await waitOverlay(app, "picker");
    const state = app.overlay.getState();
    if (state.kind !== "picker") throw new Error("missing auth picker");
    expect(state.request.options.map((option) => option.value)).toEqual([
      "import",
      "browser",
      "manual",
    ]);
    cancelOverlay(app);
    await waitOverlay(app, "keys-editor");
    cancelOverlay(app);
    await result;
  });

  it("puts the headless method before browser over SSH", async () => {
    vi.stubEnv("SSH_CONNECTION", "fixture ssh");
    const app = services();
    const result = openLlmKeysEditor(app, "antigravity");
    await waitOverlay(app, "keys-editor");
    app.overlay.answerKeys({ action: "pick", rows: [], activeIndex: 0 });
    await waitOverlay(app, "picker");
    const state = app.overlay.getState();
    if (state.kind !== "picker") throw new Error("missing auth picker");
    expect(state.request.options.map((option) => option.value)).toEqual([
      "import",
      "manual",
      "browser",
    ]);
    cancelOverlay(app);
    await waitOverlay(app, "keys-editor");
    cancelOverlay(app);
    await result;
  });

  it("imports an agy login, stores it and shows the editor again", async () => {
    const app = services();
    const result = openLlmKeysEditor(app, "antigravity");
    await waitOverlay(app, "keys-editor");
    app.overlay.answerKeys({ action: "pick", rows: [], activeIndex: 0 });
    await waitOverlay(app, "picker");
    app.overlay.selectPicker("import");
    await waitOverlay(app, "keys-editor");
    expect(h.import).toHaveBeenCalledOnce();
    expect(h.store).toHaveBeenCalledWith({ ...T, authMethod: "consumer" });
    expect(h.keys).toHaveLength(1);
    expect(h.keys[0]).toMatchObject({
      value: T.accessToken,
      refreshToken: "antigravity-fixture-refresh",
    });
    const state = app.overlay.getState();
    if (state.kind !== "keys-editor") throw new Error("missing key editor");
    expect(state.request).toMatchObject({
      provider: "antigravity",
      heading: "ANTIGRAVITY ACCOUNTS",
      itemLabel: "account",
      addViaPicker: true,
      refreshable: true,
    });
    expect(JSON.stringify(state.request)).not.toContain(T.accessToken);
    cancelOverlay(app);
    await result;
  });

  it("runs the browser loopback flow and closes the pager on success", async () => {
    h.start.mockImplementation(
      async (options: {
        onAuthorizationUrl?: (url: string) => void;
        openBrowser?: (url: string) => Promise<void>;
      }) => {
        const url = "https://accounts.google.com/o/oauth2/auth?state=fixture";
        options.onAuthorizationUrl?.(url);
        await options.openBrowser?.(url);
        return T;
      },
    );
    const app = services();
    const result = openLlmKeysEditor(app, "antigravity");
    await waitOverlay(app, "keys-editor");
    app.overlay.answerKeys({ action: "pick", rows: [], activeIndex: 0 });
    await waitOverlay(app, "picker");
    const notice = vi.spyOn(app.session, "notice");
    app.overlay.selectPicker("browser");
    await vi.waitFor(() =>
      expect(notice).toHaveBeenCalledWith("info", "Google Antigravity authenticated · fixture@example.com"),
    );
    await waitOverlay(app, "keys-editor");
    expect(h.start).toHaveBeenCalledWith({
      signal: expect.any(AbortSignal),
      onAuthorizationUrl: expect.any(Function),
      openBrowser: expect.any(Function),
    });
    expect(h.browser).toHaveBeenCalledWith("https://accounts.google.com/o/oauth2/auth?state=fixture");
    cancelOverlay(app);
    await result;
  });

  it("aborts the browser loopback server when the pager closes", async () => {
    h.start.mockImplementation(
      (options: { signal: AbortSignal; onAuthorizationUrl?: (url: string) => void }) => {
        options.onAuthorizationUrl?.("https://accounts.google.com/o/oauth2/auth?client_id=fixture");
        return new Promise((_resolve, reject) => {
          options.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      },
    );
    const app = services();
    const result = openLlmKeysEditor(app, "antigravity");
    await waitOverlay(app, "keys-editor");
    app.overlay.answerKeys({ action: "pick", rows: [], activeIndex: 0 });
    await waitOverlay(app, "picker");
    app.overlay.selectPicker("browser");
    await waitOverlay(app, "pager");
    await vi.waitFor(() => {
      const current = app.overlay.getState();
      if (current.kind !== "pager") throw new Error("missing pager");
      expect(current.body).toContain("https://accounts.google.com/o/oauth2/auth?client_id=fixture");
    });
    const options = h.start.mock.calls[0]?.[0] as { signal: AbortSignal };
    cancelOverlay(app);
    await waitOverlay(app, "picker");
    expect(options.signal.aborted).toBe(true);
    expect(h.store).not.toHaveBeenCalled();
    cancelOverlay(app);
    await waitOverlay(app, "keys-editor");
    cancelOverlay(app);
    await result;
  });

  it("exchanges a pasted code in the headless flow", async () => {
    const app = services();
    const result = openLlmKeysEditor(app, "antigravity");
    await waitOverlay(app, "keys-editor");
    app.overlay.answerKeys({ action: "pick", rows: [], activeIndex: 0 });
    await waitOverlay(app, "picker");
    app.overlay.selectPicker("manual");
    await waitOverlay(app, "secret");
    const state = app.overlay.getState();
    if (state.kind !== "secret") throw new Error("missing secret prompt");
    expect(state.request.prompt).toContain("https://accounts.google.com/o/oauth2/auth?client_id=fixture");
    expect(state.request.reveal).toBe(true);
    app.overlay.answerSecret("pasted-code");
    await waitOverlay(app, "keys-editor");
    expect(h.exchange).toHaveBeenCalledWith({
      input: "pasted-code",
      codeVerifier: "fixture-verifier",
      redirectUri: "https://antigravity.google/oauth-callback",
    });
    expect(h.store).toHaveBeenCalledOnce();
    cancelOverlay(app);
    await result;
  });

  it("refreshes a stored account from the keys editor", async () => {
    addSlot("slot-a", "ya29.antigravity-stored-000001");
    const app = services();
    const result = openLlmKeysEditor(app, "antigravity");
    await waitOverlay(app, "keys-editor");
    app.overlay.answerKeys({ action: "refresh", slotId: "slot-a", rows: [], activeIndex: 0 });
    await waitOverlay(app, "keys-editor");
    expect(h.refresh).toHaveBeenCalledWith("slot-a");
    expect(h.keys[0]!.value).toBe("ya29.antigravity-refreshed-000001");
    cancelOverlay(app);
    await result;
  });

  it("saves edits, disabled flags and the active account from the keys editor", async () => {
    addSlot("slot-a", "ya29.antigravity-stored-000001");
    addSlot("slot-b", "ya29.antigravity-stored-000002");
    const app = services();
    const result = openLlmKeysEditor(app, "antigravity");
    await waitOverlay(app, "keys-editor");
    app.overlay.answerKeys({
      action: "save",
      rows: [
        { slotId: "slot-a", value: "", disabled: true },
        { slotId: "slot-b", value: "", disabled: false },
      ],
      activeIndex: 1,
    });
    await result;
    expect(h.save).toHaveBeenCalledWith(
      "antigravity",
      ["ya29.antigravity-stored-000001", "ya29.antigravity-stored-000002"],
      1,
      ["ya29.antigravity-stored-000001"],
    );
  });

  it("resets all stored antigravity keys", async () => {
    addSlot("slot-a", "ya29.antigravity-stored-000001");
    const app = services();
    const result = openLlmKeysEditor(app, "antigravity");
    await waitOverlay(app, "keys-editor");
    app.overlay.answerKeys({ action: "reset" });
    await result;
    expect(h.reset).toHaveBeenCalledWith("antigravity");
  });

  it("authenticates before activating /provider antigravity", async () => {
    const app = services();
    expect(await app.commands.dispatch({ name: "provider", args: "antigravity" })).toBe(true);
    await waitOverlay(app, "picker");
    expect(app.session.getState().provider).toBe("free");
    app.overlay.selectPicker("import");
    await vi.waitFor(() => expect(app.session.getState().provider).toBe("antigravity"));
    expect(h.store).toHaveBeenCalledOnce();
    expect(app.session.getState().model).toBe("gemini-helium-high");
  });
});
