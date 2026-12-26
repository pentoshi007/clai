import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getConfig, updateConfig } from "../../src/store/config.js";
import {
  createCompositionRoot,
  type AppServices,
} from "../../src/ui-core/bootstrap/composition-root.js";
import { attachCommandHandlers } from "../../src/ui-core/commands/command-handlers.js";
import { detectCapabilities } from "../../src/ui-core/bootstrap/capabilities.js";
import type { PersistencePort } from "../../src/app/ports/persistence-port.js";
import { chordFromKey } from "../../src/classic/input/chord-from-key.js";
import { RawDecoder } from "../../src/classic/input/raw-decoder.js";
import { FeedBlockCache, buildFeedBlocks } from "../../src/classic/feed/feed-blocks.js";
import { createInkTheme } from "../../src/classic/render/ink-theme.js";
import type { Identity } from "../../src/identity.js";
import { feedView, scriptedTurn } from "../classic/feed/fixture.js";

function fakePersistence(): PersistencePort {
  return {
    async saveSession() {},
    async loadPlan() {
      return undefined;
    },
    async savePlan() {},
    async deletePlan() {},
  };
}

function buildServices(): AppServices {
  const services = createCompositionRoot({
    persistence: fakePersistence(),
    capabilities: detectCapabilities({
      env: {},
      stdoutIsTTY: true,
      stdinIsTTY: true,
      columns: 120,
      rows: 40,
    }),
  });
  attachCommandHandlers(services);
  return services;
}

function toastMessages(services: AppServices): readonly string[] {
  return services.toast.getToasts().map((toast) => toast.message);
}

function hasToast(services: AppServices, fragment: string): boolean {
  return toastMessages(services).some((message) => message.includes(fragment));
}

const HISTORY = [
  { role: "user" as const, content: "fix the failing test" },
  { role: "assistant" as const, content: "done" },
];

describe("identity switch flow", () => {
  beforeEach(() => {
    updateConfig({ disableKeychain: true, defaultIdentity: "developer" });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    updateConfig({ defaultIdentity: "developer" });
  });

  it("/identity opens a 2-option picker with the active identity marked", async () => {
    const services = buildServices();
    await services.commands.dispatch({ name: "identity", args: "" });
    const overlay = services.overlay.getState();
    expect(overlay.kind).toBe("picker");
    if (overlay.kind !== "picker") return;
    expect(overlay.request.options.map((option) => option.value)).toEqual([
      "developer",
      "hacker",
    ]);
    expect(overlay.request.options[0]?.active).toBe(true);
    expect(overlay.request.options[0]?.label).toBe("Developer");
    expect(overlay.request.options[1]?.label).toBe("Hacker");
    services.overlay.selectPicker("hacker");
    expect(services.overlay.getState().kind).toBe("none");
    expect(services.session.getState().identity).toBe("hacker");
    expect(toastMessages(services).filter((message) => message.startsWith("Identity"))).toEqual(["Identity · Hacker"]);
    expect(toastMessages(services).join(" ")).not.toMatch(/Aqua|Orange|theme:/);
    expect(getConfig().defaultIdentity).toBe("developer");
  });

  it("/identity accepts only canonical developer and hacker names", async () => {
    const services = buildServices();
    await services.commands.dispatch({ name: "identity", args: "hacker" });
    expect(services.session.getState().identity).toBe("hacker");
    await services.commands.dispatch({ name: "identity", args: "developer" });
    expect(services.session.getState().identity).toBe("developer");
    for (const alias of ["hack", "operator", "sec", "redteam", "pentest", "hunter", "dev", "code", "coding"]) {
      await services.commands.dispatch({ name: "identity", args: alias });
      expect(hasToast(services, `unknown identity: ${alias}`), alias).toBe(true);
    }
    expect(getConfig().defaultIdentity).toBe("developer");
  });

  it("/identity default <name> switches and persists config", async () => {
    const services = buildServices();
    await services.commands.dispatch({ name: "identity", args: "default hacker" });
    expect(services.session.getState().identity).toBe("hacker");
    expect(getConfig().defaultIdentity).toBe("hacker");
    expect(hasToast(services, "saved as default")).toBe(true);
    await services.commands.dispatch({ name: "identity", args: "default developer" });
    expect(services.session.getState().identity).toBe("developer");
    expect(getConfig().defaultIdentity).toBe("developer");
  });

  it("/identity status reports active identity, saved default, and cache note", async () => {
    const services = buildServices();
    updateConfig({ defaultIdentity: "hacker" });
    await services.commands.dispatch({ name: "identity", args: "status" });
    expect(hasToast(services, "identity: Developer")).toBe(true);
    expect(hasToast(services, "default: Hacker")).toBe(true);
    expect(hasToast(services, "cache: fresh session")).toBe(true);
    expect(toastMessages(services).join(" ")).not.toMatch(/theme:|Aqua|Orange/);
  });

  it("rejects unknown identities and invalid defaults", async () => {
    const services = buildServices();
    await services.commands.dispatch({ name: "identity", args: "nope" });
    expect(services.session.getState().identity).toBe("developer");
    expect(hasToast(services, "unknown identity: nope")).toBe(true);
    await services.commands.dispatch({ name: "identity", args: "default nope" });
    expect(getConfig().defaultIdentity).toBe("developer");
    expect(hasToast(services, "unknown identity: nope")).toBe(true);
  });

  it("blocks switching while a turn or compaction is running", async () => {
    const services = buildServices();
    const base = services.session.getState();
    const spy = vi.spyOn(services.session, "getState");
    spy.mockReturnValue({ ...base, running: true });
    await services.commands.dispatch({ name: "identity", args: "hacker" });
    expect(services.session.identity).toBe("developer");
    expect(hasToast(services, "Wait for the current turn/compaction to finish")).toBe(true);
    spy.mockReturnValue({ ...base, compacting: true });
    await services.commands.dispatch({ name: "identity", args: "hacker" });
    expect(services.session.identity).toBe("developer");
  });

  it("switches instantly on a fresh session via /identity, /developer, and /hacker only", async () => {
    const services = buildServices();
    for (const removed of ["dev", "hack", "operator", "sec", "redteam"]) {
      expect(await services.commands.dispatch({ name: removed, args: "" }), removed).toBe(false);
    }
    expect(await services.commands.dispatch({ name: "hacker", args: "" })).toBe(true);
    expect(services.session.getState().identity).toBe("hacker");
    expect(hasToast(services, "Switched to")).toBe(false);
    expect(await services.commands.dispatch({ name: "developer", args: "" })).toBe(true);
    expect(services.session.getState().identity).toBe("developer");
    await services.commands.dispatch({ name: "identity", args: "hacker" });
    expect(services.session.getState().identity).toBe("hacker");
    await services.commands.dispatch({ name: "identity", args: "developer" });
    expect(services.session.getState().identity).toBe("developer");
    await services.commands.dispatch({ name: "identity", args: "developer" });
    expect(services.session.getState().identity).toBe("developer");
    expect(hasToast(services, "already active")).toBe(true);
  });

  it("/hacker and /developer switch in-session with warnings when history exists", async () => {
    const services = buildServices();
    services.session.loadHistory(HISTORY, { identity: "developer" });
    expect(await services.commands.dispatch({ name: "hacker", args: "" })).toBe(true);
    expect(services.session.getState().identity).toBe("hacker");
    expect(hasToast(services, "Switched to Hacker")).toBe(true);
    expect(hasToast(services, "one-time cache miss")).toBe(true);
    expect(services.overlay.getState().kind).toBe("none");

    expect(await services.commands.dispatch({ name: "developer", args: "" })).toBe(true);
    expect(services.session.getState().identity).toBe("hacker");
    const overlay = services.overlay.getState();
    expect(overlay.kind).toBe("picker");
    if (overlay.kind === "picker") {
      expect(overlay.request.title).toBe("Switch to Developer");
      services.overlay.selectPicker("same-session");
    }
    expect(services.session.getState().identity).toBe("developer");
    expect(hasToast(services, "prior history stays in context")).toBe(true);
  });

  it("developer -> hacker with history switches immediately with a cache-miss notice", async () => {
    const services = buildServices();
    services.session.loadHistory(HISTORY, { identity: "developer" });
    expect(services.session.getState().historyLength).toBe(2);
    await services.commands.dispatch({ name: "identity", args: "hacker" });
    expect(services.session.getState().identity).toBe("hacker");
    expect(hasToast(services, "Switched to Hacker")).toBe(true);
    expect(hasToast(services, "one-time cache miss")).toBe(true);
    expect(services.overlay.getState().kind).toBe("none");
  });

  it("hacker -> developer with history offers a 2-option clean-session confirmation", async () => {
    const services = buildServices();
    services.session.loadHistory(HISTORY, { identity: "hacker" });
    await services.commands.dispatch({ name: "identity", args: "developer" });
    expect(services.session.getState().identity).toBe("hacker");
    const overlay = services.overlay.getState();
    expect(overlay.kind).toBe("picker");
    if (overlay.kind !== "picker") return;
    expect(overlay.request.title).toBe("Switch to Developer");
    expect(overlay.request.options.map((option) => option.value)).toEqual([
      "new-session",
      "same-session",
    ]);
    expect(overlay.request.options[0]?.label).toBe(
      "Start new Developer session (Recommended)",
    );
    expect(overlay.request.options[0]?.active).toBe(true);
    expect(overlay.request.options[1]?.label).toBe("Switch in this session");

    const oldSessionId = services.session.sessionId;
    const purgeSpy = vi.spyOn(services.session.subagents, "purge");
    services.overlay.selectPicker("new-session");
    expect(purgeSpy).not.toHaveBeenCalled();
    expect(services.overlay.getState().kind).toBe("none");
    expect(services.session.getState().identity).toBe("developer");
    expect(services.session.getState().historyLength).toBe(0);
    expect(services.session.sessionId).not.toBe(oldSessionId);
    await vi.waitFor(() => {
      expect(hasToast(services, "Fresh Developer session")).toBe(true);
    });
  });

  it("hacker -> developer 'Switch in this session' keeps history and warns about the cache", async () => {
    const services = buildServices();
    services.session.loadHistory(HISTORY, { identity: "hacker" });
    await services.commands.dispatch({ name: "identity", args: "developer" });
    const overlay = services.overlay.getState();
    if (overlay.kind !== "picker") throw new Error("expected picker");
    services.overlay.selectPicker("same-session");
    expect(services.session.getState().identity).toBe("developer");
    expect(services.session.getState().historyLength).toBe(2);
    expect(hasToast(services, "prior history stays in context")).toBe(true);
    expect(hasToast(services, "one-time cache miss")).toBe(true);
  });

  it("hacker -> developer on a fresh session switches without the confirmation picker", async () => {
    const services = buildServices();
    services.session.setIdentity("hacker");
    await services.commands.dispatch({ name: "identity", args: "developer" });
    expect(services.overlay.getState().kind).toBe("none");
    expect(services.session.getState().identity).toBe("developer");
  });

  it("f6 and ctrl+i resolve to the identity cycle action and leave Tab untouched", () => {
    const services = buildServices();
    expect(services.router.resolve("f6", "global")).toBe("app.cycle-identity");
    expect(services.router.resolve("ctrl+i", "global")).toBe("app.cycle-identity");
    expect(services.router.resolve("ctrl+i", "composer")).toBe("app.cycle-identity");
    expect(services.router.resolve("tab", "global")).toBe("focus.next-region");
  });

  it("keeps 0x09 as Tab and routes CSI-u Ctrl+I and F6 to the identity cycle", () => {
    const services = buildServices();
    const decode = (bytes: string): string => {
      const decoder = new RawDecoder();
      const key = [...decoder.push(bytes), ...decoder.flush()]
        .flatMap((event) => (event.type === "key" ? [event.key] : []))
        .at(0);
      if (!key) throw new Error(`no key event for ${JSON.stringify(bytes)}`);
      return chordFromKey(key);
    };

    const tab = decode("\t");
    expect(tab).toBe("tab");
    expect(services.router.resolve(tab, "global")).toBe("focus.next-region");
    const ctrlI = decode("\x1b[105;5u");
    expect(ctrlI).toBe("ctrl+i");
    expect(services.router.resolve(ctrlI, "global")).toBe("app.cycle-identity");
    const f6 = decode("\x1b[17~");
    expect(f6).toBe("f6");
    expect(services.router.resolve(f6, "global")).toBe("app.cycle-identity");
  });

  it("invalidates cached Classic feed blocks when the identity switches", async () => {
    const services = buildServices();
    const turn = scriptedTurn();
    const cache = new FeedBlockCache();
    const viewFor = (identity: Identity) => ({
      ...feedView(turn, { columns: 80 }),
      ink: createInkTheme({ themeHint: "dark", colorMode: "truecolor", unicode: true, identity }),
    });

    const developer = buildFeedBlocks(turn.state, viewFor(services.session.getState().identity), cache);
    const closedDeveloper = developer.filter((block) => !block.open);
    expect(closedDeveloper.length).toBeGreaterThan(0);

    await services.commands.dispatch({ name: "identity", args: "hacker" });
    const identity = services.session.getState().identity;
    expect(identity).toBe("hacker");
    const hacker = buildFeedBlocks(turn.state, viewFor(identity), cache);
    for (const block of closedDeveloper) {
      const repainted = hacker.find((candidate) => candidate.itemId === block.itemId);
      expect(repainted, block.itemId).toBeDefined();
      expect(repainted, block.itemId).not.toBe(block);
    }
  });
});
