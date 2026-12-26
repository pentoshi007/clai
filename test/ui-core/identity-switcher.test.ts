import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PersistencePort } from "../../src/app/ports/persistence-port.js";
import { createInkTheme } from "../../src/classic/render/ink-theme.js";
import { plainText } from "../../src/classic/render/ansi-text.js";
import {
  identitySwitcherHitColumns,
  statusRows,
  statusRowsWanted,
  type StatusViewInput,
} from "../../src/classic/chrome/status-rows.js";
import { updateConfig } from "../../src/store/config.js";
import * as history from "../../src/store/history.js";
import {
  createCompositionRoot,
  type AppServices,
} from "../../src/ui-core/bootstrap/composition-root.js";
import { detectCapabilities } from "../../src/ui-core/bootstrap/capabilities.js";
import { attachCommandHandlers } from "../../src/ui-core/commands/command-handlers.js";
import { renderIntroHeaderLines } from "../../src/ui-core/rendering/intro-header.js";
import {
  IDENTITY_SWITCHER_WIDE_COLUMNS,
  identityStatusBadge,
  identitySwitcherPills,
  identitySwitcherTotalWidth,
  showIdentitySwitcher,
} from "../../src/ui-core/rendering/identity-switcher.js";

const ink = createInkTheme({ themeHint: "dark", colorMode: "none", unicode: true });
const asciiInk = createInkTheme({ themeHint: "dark", colorMode: "none", unicode: false });

function statusInput(
  columns: number,
  overrides: Partial<StatusViewInput> = {},
): StatusViewInput {
  return {
    ink,
    columns,
    allocatedRows: 1,
    contextChip: undefined,
    contextUsage: undefined,
    running: false,
    compacting: false,
    activity: undefined,
    cancelArmed: false,
    tick: 0,
    hasDraft: false,
    planVisible: false,
    hasActivePlan: false,
    identity: "developer",
    historyLength: 0,
    ...overrides,
  };
}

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

describe("showIdentitySwitcher", () => {
  it("is visible only on an idle fresh session", () => {
    expect(showIdentitySwitcher({ historyLength: 0, running: false, compacting: false })).toBe(true);
    expect(showIdentitySwitcher({ historyLength: 0, running: true, compacting: false })).toBe(false);
    expect(showIdentitySwitcher({ historyLength: 0, running: false, compacting: true })).toBe(false);
    expect(showIdentitySwitcher({ historyLength: 1, running: false, compacting: false })).toBe(false);
    expect(showIdentitySwitcher({ historyLength: 3, running: true, compacting: true })).toBe(false);
  });
});

describe("identity switcher pills and badges", () => {
  it("uses full labels at md/lg widths and compact labels below", () => {
    const wide = identitySwitcherPills("developer", { compact: false, unicode: true });
    expect(wide.map((pill) => pill.text)).toEqual(["● Developer", "Hacker"]);
    const compact = identitySwitcherPills("hacker", { compact: true, unicode: true });
    expect(compact.map((pill) => pill.text)).toEqual(["DEV", "● HACK"]);
    expect(IDENTITY_SWITCHER_WIDE_COLUMNS).toBe(68);
  });

  it("falls back to an ASCII asterisk marker when unicode is unavailable", () => {
    const pills = identitySwitcherPills("developer", { compact: true, unicode: false });
    expect(pills.map((pill) => pill.text)).toEqual(["* DEV", "HACK"]);
  });

  it("reports identical total widths for both UIs", () => {
    const pills = identitySwitcherPills("developer", { compact: false, unicode: true });
    expect(identitySwitcherTotalWidth(pills)).toBe(21);
  });

  it("derives the hacker status badge per density and keeps developer clean", () => {
    expect(identityStatusBadge("developer", "lg", true)).toBeUndefined();
    expect(identityStatusBadge("hacker", "lg", true)).toEqual({ text: "HACKER", solid: true });
    expect(identityStatusBadge("hacker", "md", true)).toEqual({ text: "HACK", solid: true });
    expect(identityStatusBadge("hacker", "sm", true)).toEqual({ text: "HACK", solid: true });
    expect(identityStatusBadge("hacker", "xs", true)).toEqual({ text: "●", solid: false });
    expect(identityStatusBadge("hacker", "xs", false)).toEqual({ text: "*", solid: false });
  });
});

describe("classic status row identity surfaces", () => {
  it("renders clickable pills flush left on a fresh session and reports matching hit columns", () => {
    const row = plainText(statusRows(statusInput(120))[0]!);
    expect(row.startsWith(" ● Developer  Hacker")).toBe(true);
    const columns = identitySwitcherHitColumns(statusInput(120));
    expect(columns?.developer).toEqual({ left: 0, width: 13 });
    expect(columns?.hacker).toEqual({ left: 13, width: 8 });
    expect(row.slice(0, 13)).toBe(" ● Developer ");
    expect(row.slice(13, 21)).toBe(" Hacker ");
    expect(statusRowsWanted()).toBe(1);
  });

  it("marks the active hacker pill and supports ASCII markers", () => {
    const hacker = plainText(statusRows(statusInput(120, { identity: "hacker" }))[0]!);
    expect(hacker.startsWith(" Developer  ● Hacker")).toBe(true);
    const ascii = plainText(statusRows(statusInput(120, { ink: asciiInk }))[0]!);
    expect(ascii.startsWith(" * Developer  Hacker")).toBe(true);
  });

  it("hides the switcher while running or compacting and once history exists", () => {
    const running = statusInput(120, { running: true, activity: "working" });
    expect(plainText(statusRows(running)[0]!)).not.toContain("Developer");
    expect(identitySwitcherHitColumns(running)).toBeUndefined();
    const compacting = statusInput(120, { compacting: true });
    expect(plainText(statusRows(compacting)[0]!)).not.toContain("Developer");
    expect(identitySwitcherHitColumns(compacting)).toBeUndefined();
    const used = statusInput(120, { historyLength: 2 });
    expect(plainText(statusRows(used)[0]!)).not.toContain("Developer");
    expect(identitySwitcherHitColumns(used)).toBeUndefined();
  });

  it("keeps developer chrome clean and shows HACKER/HACK/tint for hacker sessions", () => {
    const developer = plainText(statusRows(statusInput(120, { historyLength: 2 }))[0]!);
    expect(developer).not.toContain("Developer");
    expect(developer).not.toContain("HACK");
    expect(plainText(statusRows(statusInput(120, { historyLength: 2, identity: "hacker" }))[0]!)).toContain("HACKER");
    expect(plainText(statusRows(statusInput(80, { historyLength: 2, identity: "hacker" }))[0]!)).toContain("HACK");
    const narrow = plainText(statusRows(statusInput(40, { historyLength: 2, identity: "hacker" }))[0]!);
    expect(narrow).toContain("●");
    expect(narrow).not.toContain("HACK");
    expect(plainText(statusRows(statusInput(40, { historyLength: 2, identity: "hacker", ink: asciiInk }))[0]!)).toContain("*");
  });

  it("omits pills gracefully when the row cannot fit them and keeps one row", () => {
    for (const columns of [10, 20, 40, 68, 120]) {
      const input = statusInput(columns);
      const rows = statusRows(input);
      expect(rows).toHaveLength(1);
      if (columns === 10) {
        expect(identitySwitcherHitColumns(input)).toBeUndefined();
        expect(plainText(rows[0]!)).not.toContain("Developer");
      }
    }
  });

  it("keeps the switcher alongside location and context metrics without overflow", () => {
    const input = statusInput(140, { cwd: "~/repo/clai", branch: "main", showLocation: true });
    const row = statusRows(input)[0]!;
    expect(plainText(row)).toContain("● Developer");
    expect(plainText(row)).toContain("~/repo/clai");
    expect(identitySwitcherHitColumns(input)?.developer?.left).toBe(0);
  });
});

describe("intro header identity badge", () => {
  const base = {
    version: "5.20.0",
    mode: "agent",
    provider: "openai",
    model: "gpt-5.4",
    permissions: "default",
    workdir: "/tmp/project",
  };

  it("shows a HACKER badge for hacker and keeps developer clean", () => {
    for (const width of [40, 120]) {
      const hacker = renderIntroHeaderLines({ ...base, width, identity: "hacker" })
        .map((line) => plainText(line))
        .join("\n");
      expect(hacker).toContain("HACKER");
      const developer = renderIntroHeaderLines({ ...base, width, identity: "developer" })
        .map((line) => plainText(line))
        .join("\n");
      expect(developer).not.toContain("HACKER");
    }
  });
});

describe("/history identity marker", () => {
  beforeEach(() => {
    updateConfig({ disableKeychain: true, defaultIdentity: "developer" });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    updateConfig({ defaultIdentity: "developer" });
  });

  it("tags hacker sessions with [HACK] and leaves developer rows clean", async () => {
    vi.spyOn(history, "listSessionSummaries").mockResolvedValue([
      {
        id: "sess-hack",
        name: "Recon",
        itemCount: 3,
        createdAt: "2026-08-01T10:00:00.000Z",
        updatedAt: "2026-08-01T10:05:00.000Z",
        cwd: "/tmp/project",
        identity: "hacker",
      },
      {
        id: "sess-dev",
        name: "Refactor",
        itemCount: 2,
        createdAt: "2026-08-02T10:00:00.000Z",
        updatedAt: "2026-08-02T10:05:00.000Z",
        cwd: "/tmp/project",
      },
    ] as never);
    const services = buildServices();
    await services.commands.dispatch({ name: "history", args: "" });
    const overlay = services.overlay.getState();
    expect(overlay.kind).toBe("picker");
    if (overlay.kind !== "picker") return;
    const labels = overlay.request.options.map((option) => option.label);
    expect(labels).toContain("Recon [HACK]");
    expect(labels).toContain("Refactor");
    expect(labels.some((label) => label.includes("Current session") && label.includes("[HACK]"))).toBe(false);
  });

  it("tags the current session row when the session is hacker", async () => {
    vi.spyOn(history, "listSessionSummaries").mockResolvedValue([
      {
        id: "sess-other",
        name: "Other",
        itemCount: 1,
        createdAt: "2026-08-01T10:00:00.000Z",
        updatedAt: "2026-08-01T10:05:00.000Z",
        cwd: "/tmp/project",
      },
    ] as never);
    const services = buildServices();
    services.session.setIdentity("hacker");
    await services.commands.dispatch({ name: "history", args: "" });
    const overlay = services.overlay.getState();
    expect(overlay.kind).toBe("picker");
    if (overlay.kind !== "picker") return;
    expect(overlay.request.options[0]?.label).toContain("[HACK]");
  });
});
