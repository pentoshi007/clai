import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCompositionRoot, type AppServices } from "../../src/ui-core/bootstrap/composition-root.js";
import { detectCapabilities } from "../../src/ui-core/bootstrap/capabilities.js";
import { attachCommandHandlers } from "../../src/ui-core/commands/command-handlers.js";
import { openLlmKeysEditor } from "../../src/ui-core/commands/key-commands.js";
import { KiroRefreshError } from "../../src/llm/kiro-auth.js";
import type { ProviderKeySlot } from "../../src/store/keys.js";

const h = vi.hoisted(() => ({
  keys: [] as ProviderKeySlot[],
  activeIndex: 0,
  refresh: vi.fn(),
  replace: vi.fn(),
  append: vi.fn(),
  save: vi.fn(),
  reset: vi.fn(),
}));

vi.mock("../../src/llm/kiro-auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/llm/kiro-auth.js")>()),
  maybeRefreshKiroCredential: h.refresh,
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

function createServices(): AppServices {
  const result = createCompositionRoot({
    provider: "kiro",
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

beforeEach(() => {
  vi.clearAllMocks();
  h.keys = [{
    id: "slot-1",
    value: "kiro-invalid-token",
    refreshToken: "aorAAAAAG-invalid",
    disabled: false,
  }];
  h.activeIndex = 0;
});

afterEach(() => {
  while (servicesInUse.length > 0) servicesInUse.pop()?.dispose();
});

describe("Kiro /set refresh handling", () => {
  it("reports a warning notice instead of rejecting when refresh fails", async () => {
    const app = createServices();
    const notices: Array<{ level: string; text: string }> = [];
    vi.spyOn(app.session, "notice").mockImplementation((level, text) => {
      notices.push({ level, text });
    });
    h.refresh.mockRejectedValue(
      new KiroRefreshError('Kiro token refresh failed (401) — run `clai auth kiro` to sign in again: {"message":"Bad credentials"}', 401, true),
    );
    const openKeysEditor = vi.spyOn(app.overlay, "openKeysEditor");
    openKeysEditor
      .mockResolvedValueOnce({
        action: "refresh",
        slotId: "slot-1",
        rows: [{ slotId: "slot-1", value: "kiro-invalid-token" }],
        activeIndex: 0,
      })
      .mockResolvedValueOnce(undefined);

    await expect(openLlmKeysEditor(app, "kiro")).resolves.toBeUndefined();
    expect(h.refresh).toHaveBeenCalledWith("kiro-invalid-token", "aorAAAAAG-invalid");
    expect(h.replace).not.toHaveBeenCalled();
    expect(notices).toContainEqual({
      level: "warn",
      text: 'Kiro token refresh failed (401) — run `clai auth kiro` to sign in again: {"message":"Bad credentials"}',
    });
    expect(openKeysEditor).toHaveBeenCalledTimes(2);
  });
});
