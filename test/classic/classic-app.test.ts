import { homedir } from "node:os";
import { createElement } from "react";
import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";

// The wiring's async branch refresh shells out to `git rev-parse --abbrev-ref
// HEAD` and overwrites `branchValue` shortly after mount. In release CI the
// checkout is a detached tag (git reports "HEAD"), which would clobber the
// value these tests set and make the directory-row assertions depend on the
// ambient git state. Pin git to "main" so they stay deterministic everywhere.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  type ExecCallback = (
    error: Error | null,
    result?: { stdout: string; stderr: string },
  ) => void;
  function execFile(
    file: string,
    args: readonly string[],
    options: unknown,
    callback?: ExecCallback,
  ): unknown {
    const cb = typeof options === "function" ? (options as ExecCallback) : callback;
    if (file === "git" && cb) {
      queueMicrotask(() => cb(null, { stdout: "main\n", stderr: "" }));
      return undefined;
    }
    return (actual.execFile as unknown as (...a: never[]) => unknown)(
      ...([file, args, options, callback] as never[]),
    );
  }
  return { ...actual, execFile };
});

// readBranchFromGitDir reads .git/HEAD directly from the filesystem, bypassing
// the execFile mock above. In release CI (detached tag checkout) .git/HEAD
// contains a SHA, so it returns "HEAD" — clobbering the "main" value the test
// sets. Mock it to return undefined so the execFile fallback (mocked to "main")
// is used instead.
vi.mock("../../src/classic/app/git-branch.js", () => ({
  readBranchFromGitDir: () => Promise.resolve(undefined),
}));
vi.mock("../../src/os/git-executable.js", () => ({ gitExecutable: () => "git" }));
import type { PersistencePort } from "../../src/app/ports/persistence-port.js";
import { ClassicApp, statusRowText } from "../../src/classic/app/ClassicApp.js";
import {
  createClassicAppWiring,
  type ClassicAppWiring,
} from "../../src/classic/app/app-wiring.js";
import { allocateChrome } from "../../src/classic/chrome/row-budget.js";
import { detectCapabilities } from "../../src/ui-core/bootstrap/capabilities.js";
import {
  createCompositionRoot,
  type AppServices,
} from "../../src/ui-core/bootstrap/composition-root.js";
import { ServicesProvider } from "../../src/ui-core/react/providers.js";
import { relativizeHome } from "../../src/classic/chrome/status-rows.js";
import type { SessionPlan } from "../../src/store/plan.js";
import { getConfig, updateConfig } from "../../src/store/config.js";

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

function buildServices(columns = 80, model = "llama-3.3-70b"): AppServices {
  return createCompositionRoot({
    persistence: fakePersistence(),
    mode: "ask",
    thinking: getConfig().thinking,
    model,
    capabilities: detectCapabilities({
      env: {},
      stdoutIsTTY: true,
      stdinIsTTY: true,
      columns,
      rows: 24,
    }),
  });
}

function activePlan(sessionId: string): SessionPlan {
  return {
    sessionId,
    goal: "Test active plan",
    detail: "",
    tasks: [{ id: "t1", title: "Run test", state: "in_progress" }],
    status: "in_progress",
    kind: "testing",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function buildWiring(services: AppServices, columns = 100, rows = 24): ClassicAppWiring {
  return createClassicAppWiring({
    services,
    mouse: false,
    resizeSource: {
      columns,
      rows,
      on: () => undefined,
      off: () => undefined,
    },
  });
}

describe("statusRowText", () => {
  it("shows the mode, model, and exit hint", () => {
    expect(
      statusRowText({ mode: "agent", model: "gpt-oss", running: false, columns: 80 }),
    ).toBe("AGENT · gpt-oss · ctrl+C twice to exit");
  });

  it("reports a missing model", () => {
    expect(
      statusRowText({ mode: "ask", model: undefined, running: false, columns: 80 }),
    ).toContain("no model");
  });

  it("replaces the hint while a turn runs", () => {
    expect(
      statusRowText({ mode: "ask", model: "m", running: true, columns: 80 }),
    ).toBe("ASK · m · working");
  });

  it("never exceeds the usable width", () => {
    for (const columns of [1, 2, 8, 20, 40, 80]) {
      const row = statusRowText({
        mode: "agent",
        model: "a-very-long-model-identifier",
        running: false,
        columns,
      });
      expect(row.length).toBeLessThanOrEqual(Math.max(1, columns - 1));
    }
  });
});

describe("ClassicApp", () => {
  it("shows the enabled model effort on the composer boundary", () => {
    const previousThinking = getConfig().thinking;
    updateConfig({ thinking: { enabled: true, effort: "high" } });
    const services = buildServices(80, "deepseek-v4-flash-free");
    const wiring = buildWiring(services);
    const { lastFrame, unmount } = render(
      createElement(ServicesProvider, {
        services,
        children: createElement(ClassicApp, { wiring }),
      }),
    );

    try {
      expect(lastFrame()).toContain("deepseek-v4-flash-free(high)");
    } finally {
      unmount();
      wiring.dispose();
      services.dispose();
      updateConfig({ thinking: previousThinking });
    }
  });

  it("omits the effort for a model the route sends no reasoning control for", () => {
    const previousThinking = getConfig().thinking;
    const previousProvider = getConfig().defaultProvider;
    updateConfig({
      thinking: { enabled: true, effort: "high" },
      defaultProvider: "ollama",
    });
    const services = buildServices();
    const wiring = buildWiring(services);
    const { lastFrame, unmount } = render(
      createElement(ServicesProvider, {
        services,
        children: createElement(ClassicApp, { wiring }),
      }),
    );

    try {
      expect(lastFrame()).toContain("llama-3.3-70b");
      expect(lastFrame()).not.toContain("llama-3.3-70b(high)");
    } finally {
      unmount();
      wiring.dispose();
      services.dispose();
      updateConfig({
        thinking: previousThinking,
        defaultProvider: previousProvider,
      });
    }
  });

  it("renders the chrome at the allocated height with the status row last", () => {
    const services = buildServices();
    const wiring = buildWiring(services);
    const { lastFrame, unmount } = render(
      createElement(ServicesProvider, {
        services,
        children: createElement(ClassicApp, { wiring }),
      }),
    );
    const rows = (lastFrame() ?? "").split("\n");
    const layout = allocateChrome({
      rows: 24,
      columns: 100,
      composerTextRows: 1,
      statusRowsWanted: 1,
      toastCount: 0,
      queueCount: 0,
      responderVisible: false,
      planVisible: false,
      planRowsWanted: 0,
      overlay: undefined,
    });
    expect(rows.length).toBeGreaterThanOrEqual(layout.total);
    expect(layout).toBeDefined();
    // The full-height allocator intentionally fills the terminal exactly.
    expect(layout.total).toBe(24);
    expect(rows.find((row) => /^━+ \S/.test(row))).toBeDefined();
    expect(rows.find((row) => /^━+.*llama-3\.3-70b.*━━$/.test(row))).toBeDefined();
    expect(rows.find((row) => /^━+/.test(row))).not.toMatch(/ (agent|ask|plan) /i);
    expect(rows.find((row) => /^❯ /.test(row))).toBeDefined();
    expect(rows.at(-1)).not.toContain("ASK");
    expect(lastFrame()).toContain("llama-3.3-70b");
    unmount();
    wiring.dispose();
    services.dispose();
  });

  it("puts the tasks hint left and cwd + branch right in the status row, like OpenTUI", async () => {
    const services = buildServices();
    const wiring = buildWiring(services, 140);
    wiring.branchValue = "main";
    services.plan.observe({
      type: "plan-updated",
      payload: {
        planId: services.session.sessionId,
        plan: activePlan(services.session.sessionId),
      },
    } as never);
    await new Promise((resolve) => setTimeout(resolve, 60));
    const { lastFrame, unmount } = render(
      createElement(ServicesProvider, {
        services,
        children: createElement(ClassicApp, { wiring }),
      }),
    );

    try {
      const status = (lastFrame() ?? "").split("\n").at(-1)!.replace(/\x1b\[[0-9;]*m/g, "");
      const cwd = relativizeHome(wiring.getSnapshot().cwd, homedir());
      expect(status).toContain("ctrl+H:tasks");
      expect(status.indexOf("ctrl+H:tasks")).toBeLessThan(status.indexOf(cwd.slice(0, 8)));
      expect(status.indexOf(cwd.slice(0, 8))).toBeLessThan(status.indexOf("\ue0a0 main"));
      expect(status).not.toContain("Tasks active");

      wiring.setPlanVisible(true);
      await new Promise((resolve) => setTimeout(resolve, 60));
      // The open pane keeps the toggle, highlighted, so ctrl+H stays discoverable.
      expect((lastFrame() ?? "").split("\n").at(-1)).toContain("ctrl+H:tasks");
    } finally {
      unmount();
      wiring.dispose();
      services.dispose();
    }
  });

  it("keeps every rendered row inside the terminal width", () => {
    const services = buildServices();
    const wiring = buildWiring(services);
    const { lastFrame, unmount } = render(
      createElement(ServicesProvider, {
        services,
        children: createElement(ClassicApp, { wiring }),
      }),
    );
    for (const line of (lastFrame() ?? "").split("\n")) {
      expect(line.replace(/\x1b\[[0-9;]*m/g, "").length).toBeLessThanOrEqual(100);
    }
    unmount();
    wiring.dispose();
    services.dispose();
  });
});


describe("degenerate terminal sizes", () => {
  it("falls back to the default size when the tty reports zero", () => {
    const capabilities = detectCapabilities({
      env: {},
      stdoutIsTTY: true,
      stdinIsTTY: true,
      columns: 0,
      rows: 0,
    });
    expect(capabilities.columns).toBe(80);
    expect(capabilities.rows).toBe(24);
  });
});
