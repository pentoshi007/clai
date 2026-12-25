import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invalidateModelLists } from "../../src/llm/model-list-cache.js";
import { stopProviderBalancePolling } from "../../src/llm/provider-balance.js";
import { storeSupergrokAccount } from "../../src/llm/supergrok/supergrok-accounts.js";
import { decodeSupergrokCredential } from "../../src/llm/supergrok/supergrok-credential.js";
import { openSystemBrowser } from "../../src/mcp/auth/loopback.js";
import { getProviderKeys, unsetProviderSecret } from "../../src/store/keys.js";
import { detectCapabilities } from "../../src/ui-core/bootstrap/capabilities.js";
import { createCompositionRoot, type AppServices } from "../../src/ui-core/bootstrap/composition-root.js";
import { attachCommandHandlers } from "../../src/ui-core/commands/command-handlers.js";
import { openSupergrokKeysFlow } from "../../src/ui-core/commands/keys/supergrok.js";
import { handleModel, handleReasoning } from "../../src/ui-core/commands/picker-commands.js";
import { handleUsage } from "../../src/ui-core/commands/session-commands.js";
import { fixtureCredential, fixtureJwt, stubXai } from "../helpers/supergrok-fixtures.js";

const servicesInUse: AppServices[] = [];
const invocation = (args = "") => ({ args }) as Parameters<typeof handleModel>[1];

function services(provider: "free" | "supergrok" = "supergrok", model = "grok-9-nova"): AppServices {
  const app = createCompositionRoot({
    provider, ...(provider === "supergrok" ? { model } : {}), noHistory: true,
    persistence: { async saveSession() {}, async loadPlan() { return undefined; }, async savePlan() {}, async deletePlan() {} },
    capabilities: detectCapabilities({ env: {}, stdoutIsTTY: true, stdinIsTTY: true, columns: 100, rows: 30 }),
  });
  attachCommandHandlers(app);
  servicesInUse.push(app);
  return app;
}

function stubSignIn(account: string): void {
  stubXai({
    "/oauth2/device/code": Response.json({
      device_code: "d", user_code: "ABCD-1234", verification_uri: "https://accounts.x.ai/oauth2/device", expires_in: 600, interval: 0.05,
    }),
    "/oauth2/token": [Response.json({ error: "authorization_pending" }, { status: 400 }), Response.json({
      access_token: fixtureJwt({ sub: account }), refresh_token: `refresh-${account}`, expires_in: 3600, id_token: fixtureJwt({ email: `${account}@test.invalid` }),
    })],
  });
}

async function waitOverlay(app: AppServices, kind: string): Promise<void> {
  await vi.waitFor(() => expect(app.overlay.getState().kind).toBe(kind));
}

beforeEach(async () => {
  invalidateModelLists("supergrok");
  await unsetProviderSecret("supergrok");
  for (const name of ["DISPLAY", "WAYLAND_DISPLAY", "SSH_TTY", "SSH_CONNECTION", "SSH_CLIENT", "CI", "CLAI_NO_BROWSER", "BROWSER"]) vi.stubEnv(name, "");
  vi.mocked(openSystemBrowser).mockClear();
});

afterEach(() => {
  stopProviderBalancePolling();
  for (const app of servicesInUse.splice(0)) app.dispose();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("Grok subscription in the terminal UI", () => {
  it("adds a second account through the headless link without opening a browser", async () => {
    vi.stubEnv("SSH_CONNECTION", "fixture");
    await storeSupergrokAccount(fixtureCredential("one"));
    stubSignIn("two");
    const app = services("free");
    const flow = openSupergrokKeysFlow(app);
    await waitOverlay(app, "keys-editor");
    app.overlay.answerKeys({ action: "pick", rows: (await getProviderKeys("supergrok")).keys.map(({ id }) => ({ slotId: id, value: "" })), activeIndex: 0 });
    await waitOverlay(app, "picker");
    const picker = app.overlay.getState();
    expect(picker.kind === "picker" && picker.request.options[0]?.value).toBe("headless");
    app.overlay.selectPicker("headless");
    await vi.waitFor(() => {
      const state = app.overlay.getState();
      expect(state.kind === "pager" && state.body).toContain("https://accounts.x.ai/oauth2/device?user_code=ABCD-1234");
    });
    await waitOverlay(app, "keys-editor");
    const accounts = (await getProviderKeys("supergrok")).keys.map(({ value }) => decodeSupergrokCredential(value)?.email);
    expect(accounts).toEqual(["one@test.invalid", "two@test.invalid"]);
    expect(openSystemBrowser).not.toHaveBeenCalled();
    if (!app.overlay.cancelBlockingPrompt()) app.overlay.close();
    await flow;
  });

  it("opens the browser on a desktop and cancels cleanly when the pager closes", async () => {
    vi.stubEnv("DISPLAY", ":0");
    stubXai({
      "/oauth2/device/code": Response.json({ device_code: "d", user_code: "A-1", verification_uri: "https://accounts.x.ai/oauth2/device", interval: 30 }),
    });
    const app = services("free");
    const flow = openSupergrokKeysFlow(app);
    await waitOverlay(app, "keys-editor");
    app.overlay.answerKeys({ action: "pick", rows: [], activeIndex: 0 });
    await waitOverlay(app, "picker");
    app.overlay.selectPicker("browser");
    await vi.waitFor(() => expect(openSystemBrowser).toHaveBeenCalledWith("https://accounts.x.ai/oauth2/device?user_code=A-1"));
    app.overlay.close();
    await waitOverlay(app, "picker");
    app.overlay.close();
    await waitOverlay(app, "keys-editor");
    if (!app.overlay.cancelBlockingPrompt()) app.overlay.close();
    await flow;
    expect((await getProviderKeys("supergrok")).keys).toEqual([]);
  });

  it("lists live models with server-provided context and efforts in /model and /effort", async () => {
    await storeSupergrokAccount(fixtureCredential("one"));
    stubXai({});
    const app = services();
    await handleModel(app, invocation());
    const models = app.overlay.getState();
    if (models.kind !== "picker") throw new Error("model picker did not open");
    expect(models.request.title).toContain("live");
    expect(models.request.options.map(({ value }) => value)).toEqual(["grok-9-nova", "grok-4.6"]);
    expect(models.request.options[0]?.description).toMatch(/750.*context.*effort max, high, low/);
    app.overlay.close();
    await handleReasoning(app, invocation());
    const efforts = app.overlay.getState();
    if (efforts.kind !== "picker") throw new Error("effort picker did not open");
    expect(efforts.request.options.map(({ value }) => value)).toEqual(["max", "high", "low", "ultra"]);
  });

  it("shows the active account and its limits in /usage", async () => {
    await storeSupergrokAccount(fixtureCredential("one"));
    await storeSupergrokAccount(fixtureCredential("two"), true);
    const end = new Date(Date.now() + 3 * 86_400_000).toISOString();
    stubXai({
      "/v1/billing": Response.json({ config: { creditUsagePercent: 25, currentPeriod: { type: "WEEKLY", end } } }),
      "/v1/user": ({ headers }) => Response.json({ email: headers.get("authorization") === "Bearer access-two-1" ? "two@test.invalid" : "wrong", subscriptionTier: "SuperGrok Heavy" }),
    });
    const app = services();
    handleUsage(app);
    await vi.waitFor(async () => {
      const state = app.overlay.getState();
      const body = state.kind === "pager" ? (await state.source!.readPage(0)).body : "";
      expect(body).toContain("Grok subscription balance");
      expect(body).toContain("two@test.invalid");
      expect(body).toContain("SuperGrok Heavy");
      expect(body).toContain("weekly limit: **75% remaining** · 25% used");
    });
  });
});
