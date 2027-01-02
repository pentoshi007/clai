import { afterEach, describe, expect, it, vi } from "vitest";
import { createCompositionRoot, type AppServices } from "../../src/ui-core/bootstrap/composition-root.js";
import { resolveUiChoice } from "../../src/ui-core/bootstrap/ui-selection.js";
import { createTurnOutcome } from "../../src/agent/turn-outcome.js";
import type { AgentPort, RunTurnHandlers, RunTurnRequest } from "../../src/app/ports/agent-port.js";
import { RuntimeViewManager } from "../../src/session-runtime/view-manager.js";
import type { RuntimeViewTerminal } from "../../src/session-runtime/view-terminal.js";
import { handleNew } from "../../src/ui-core/commands/session-commands.js";
import { runtimeTerminalOptions, runtimeViewFrame } from "../../src/session-runtime/terminal-options.js";
import { createInkTheme } from "../../src/classic/render/ink-theme.js";

vi.mock("../../src/app/controllers/session-naming.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../src/app/controllers/session-naming.js")>(),
  completeForSessionNaming: vi.fn(async () => "TITLE: Independent terminal views"),
}));

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(cleanup.splice(0).map((dispose) => dispose())); });

function fixture(agent?: AgentPort) {
  const bridge = { writeView: vi.fn(() => true), closeView: vi.fn(() => true), minimise: vi.fn(() => true), switchSession: vi.fn(() => true) };
  const mounted: Array<{ services: AppServices; terminal: RuntimeViewTerminal; input: Buffer[]; dispose: ReturnType<typeof vi.fn> }> = [];
  const manager = new RuntimeViewManager(bridge, async (services, terminal) => {
    const input: Buffer[] = [];
    terminal.stdin.on("data", (bytes: Buffer) => input.push(Buffer.from(bytes)));
    const dispose = vi.fn(async () => {});
    mounted.push({ services, terminal, input, dispose });
    return { repaint: () => true, dispose };
  });
  const run = vi.fn(async (_request: RunTurnRequest, handlers: RunTurnHandlers) => {
    handlers.onEvent({ type: "assistant-delta", text: "shared answer" });
    return createTurnOutcome({ status: "succeeded", answer: "shared answer", steps: 0, remainingCriteria: [] });
  });
  const shared = createCompositionRoot({
    agent: agent ?? { runTurn: run }, provider: "ollama", model: "fixture",
    confirm: manager.confirm, requestSecret: manager.requestSecret, askUser: manager.askUser,
    persistence: { async saveSession() {}, async loadPlan() { return undefined; }, async savePlan() {}, async deletePlan() {} },
  });
  manager.bind(shared);
  cleanup.push(async () => { await manager.dispose(); shared.dispose(); });
  const attach = (id: string, columns = 120, rows = 40): void => manager.receive({ type: "view-attach", clientId: id, columns, rows, terminal: { ui: "classic", env: { TERM: "xterm-256color" } } });
  return { bridge, manager, shared, mounted, attach, run };
}

function attachViews(manager: RuntimeViewManager, platform: NodeJS.Platform) {
  const tty = { platform, stdoutIsTTY: true, stdinIsTTY: true, columns: 120, rows: 40 };
  for (const clientId of ["classic", "tui"]) {
    const ui = resolveUiChoice({ ui: clientId }, {}, tty);
    expect(ui).toBe(platform === "win32" ? "classic" : clientId);
    if (ui === "noninteractive") throw new Error("expected interactive view");
    manager.receive({ type: "view-attach", clientId, columns: tty.columns, rows: tty.rows, terminal: { ui, env: { TERM: "xterm-256color" } } });
  }
}

describe.each(["linux", "darwin", "win32"] as const)("%s orchestration attachments", platform => {
  it.each(["developer", "hacker"] as const)("shares %s mode, keeps Ultra and cancels the right worker prompt", async identity => {
    const { manager, shared, mounted } = fixture();
    shared.session.setIdentity(identity);
    attachViews(manager, platform);
    await vi.waitFor(() => expect(mounted).toHaveLength(2));
    const classic = mounted[0]!.services;
    const other = mounted[1]!.services;
    expect(other.session.identity).toBe(identity);
    expect(await classic.commands.dispatch({ name: "effort", args: "ultra" })).toBe(true);
    expect(other.session.subagents.enabled).toBe(true);
    expect(other.session.subagents).toBe(classic.session.subagents);
    expect(await other.commands.dispatch({ name: "orchestration", args: "off" })).toBe(true);
    expect(classic.session.subagents.enabled).toBe(false);
    expect(classic.session.getState().thinking).toMatchObject({ enabled: true, ultra: true });
    expect(await other.commands.dispatch({ name: "orchestration", args: "on" })).toBe(true);
    expect(classic.session.subagents.enabled).toBe(true);
    const controller = new AbortController();
    const requester = { number: 2, title: "Review" };
    const grant = manager.confirm.confirmPentest(undefined, { requester, signal: controller.signal });
    const prompt = { kind: "confirm", request: { kind: "pentest", requester } };
    await vi.waitFor(() => expect(other.overlay.getState()).toMatchObject(prompt));
    expect(classic.overlay.isOpen()).toBe(false);
    await manager.detach("tui");
    await vi.waitFor(() => expect(classic.overlay.getState()).toMatchObject(prompt));
    controller.abort();
    await expect(grant).resolves.toBe(false);
    expect(classic.overlay.isOpen()).toBe(false);
    expect(await classic.commands.dispatch({ name: "orchestration", args: "off" })).toBe(true);
    expect(shared.session.subagents.enabled).toBe(false);
    expect(shared.session.getState().thinking).toMatchObject({ enabled: true, ultra: true });
  });
});

describe("independent attachment views", () => {
  it("carries Windows Terminal truecolor through the attachment frame into Classic view services", async () => {
    const f = fixture();
    const frame = runtimeViewFrame({
      type: "view-attach", clientId: "windows", columns: 120, rows: 40,
      terminal: runtimeTerminalOptions("classic", { WT_SESSION: "windows-terminal", CLAI_THEME: "dark" }),
    });
    if (!frame) throw new Error("invalid Windows attachment frame");
    f.manager.receive(frame);
    await vi.waitFor(() => expect(f.mounted).toHaveLength(1));
    const capabilities = f.mounted[0]!.services.capabilities;
    expect(capabilities).toMatchObject({ colorMode: "truecolor", themeHint: "dark" });
    expect(createInkTheme(capabilities).hex("#2563EB", "blue")).toContain("\u001b[38;2;37;99;235m");
  });

  it("routes input and resize to one device and keeps the other view intact", async () => {
    const f = fixture();
    f.attach("desktop");
    f.attach("phone", 38, 20);
    await vi.waitFor(() => expect(f.mounted).toHaveLength(2));
    const [desktop, phone] = f.mounted;
    const resized = vi.fn();
    desktop!.terminal.stdout.on("resize", resized);
    f.manager.receive({ type: "view-input", clientId: "phone", data: Buffer.from("private draft_界_🙂").toString("base64") });
    await vi.waitFor(() => expect(phone!.input).toHaveLength(1));
    expect(Buffer.concat(phone!.input).toString()).toBe("private draft_界_🙂");
    expect(desktop!.input).toEqual([]);
    f.manager.receive({ type: "view-resize", clientId: "phone", columns: 28, rows: 12 });
    expect(phone!.terminal.stdout.columns).toBe(28);
    expect(phone!.terminal.stdout.rows).toBe(12);
    expect(desktop!.terminal.stdout.columns).toBe(120);
    expect(desktop!.terminal.stdout.rows).toBe(40);
    expect(resized).not.toHaveBeenCalled();
    desktop!.services.overlay.openPager("desktop only", "private pager");
    expect(phone!.services.overlay.isOpen()).toBe(false);
    expect(desktop!.services.focus).not.toBe(phone!.services.focus);
  });

  it("shares one agent and its transcript while detach disposes only the calling view", async () => {
    const f = fixture();
    f.attach("desktop");
    f.attach("phone", 38, 20);
    await vi.waitFor(() => expect(f.mounted).toHaveLength(2));
    const [desktop, phone] = f.mounted;
    await desktop!.services.session.submit("one shared request");
    expect(f.run).toHaveBeenCalledTimes(1);
    expect(phone!.services.session.messages).toBe(f.shared.session.messages);
    expect(phone!.services.transcript.getState().byId).toBe(f.shared.transcript.getState().byId);
    const dispose = vi.spyOn(f.shared, "dispose");
    await f.manager.detach("desktop");
    expect(desktop!.dispose).toHaveBeenCalledTimes(1);
    const detachedOutput = Buffer.concat(f.bridge.writeView.mock.calls
      .filter(([id]) => id === "desktop")
      .map(([, bytes]) => Buffer.from(bytes as Uint8Array))
    ).toString();
    expect(detachedOutput).toContain("Worked");
    expect(detachedOutput).toContain("Resume");
    expect(detachedOutput).toContain("cannot be resumed");
    expect(phone!.dispose).not.toHaveBeenCalled();
    expect(dispose).not.toHaveBeenCalled();
    await phone!.services.session.submit("continue from phone");
    expect(f.run).toHaveBeenCalledTimes(2);
  });

  it("tags minimise and session switches with the caller even after another device types", async () => {
    const f = fixture();
    f.attach("desktop");
    f.attach("phone", 38, 20);
    await vi.waitFor(() => expect(f.mounted).toHaveLength(2));
    const [desktop] = f.mounted;
    f.manager.receive({ type: "view-input", clientId: "phone", data: Buffer.from("other input").toString("base64") });
    desktop!.services.requestMinimise();
    expect(f.bridge.minimise).toHaveBeenCalledWith("desktop");
    desktop!.services.requestSessionSwitch("another-session", false, true);
    expect(f.bridge.switchSession).toHaveBeenCalledWith("another-session", false, true, "desktop");
    const id = f.shared.session.sessionId;
    await handleNew(desktop!.services);
    expect(f.shared.session.sessionId).toBe(id);
    expect(f.bridge.switchSession).toHaveBeenLastCalledWith(expect.any(String), false, true, "desktop");
  });

  it("moves a pending confirmation to another attachment after the requesting device disconnects", async () => {
    const f = fixture();
    f.attach("desktop");
    f.attach("phone", 38, 20);
    await vi.waitFor(() => expect(f.mounted).toHaveLength(2));
    const [desktop, phone] = f.mounted;
    const answer = f.manager.ask((view) => view.overlay.openConfirm({ kind: "tool", prompt: "Approve shared work?" }), false);
    await vi.waitFor(() => expect(phone!.services.overlay.getState().kind).toBe("confirm"));
    await f.manager.detach("phone");
    await vi.waitFor(() => expect(desktop!.services.overlay.getState().kind).toBe("confirm"));
    desktop!.services.overlay.answerConfirm(true);
    await expect(answer).resolves.toBe(true);
  });

  it("preserves the permission reason when routing a tool confirmation to an attachment", async () => {
    const f = fixture();
    f.attach("desktop");
    await vi.waitFor(() => expect(f.mounted).toHaveLength(1));
    const reason = "Auto-allow cannot verify the deletion target.";
    const answer = f.manager.confirm.confirmTool({ name: "shell.exec", args: { command: "sh cleanup.sh" } }, { reason });
    const view = f.mounted[0]!.services;
    await vi.waitFor(() => expect(view.overlay.getState().kind).toBe("confirm"));
    const state = view.overlay.getState();
    if (state.kind !== "confirm") throw new Error("expected confirmation");
    expect(state.request.reason).toBe(reason);
    view.overlay.answerConfirm(false);
    await expect(answer).resolves.toBe(false);
  });

  it("keeps asynchronous agent confirmations on the terminal that submitted the turn", async () => {
    const agent: AgentPort = { async runTurn(_request, handlers) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      const approved = await handlers.confirm!.confirmAgentSwitch!({ reason: "Review shared work", tools: ["fs.read"] });
      expect(approved).toBe(true);
      return createTurnOutcome({ status: "succeeded", answer: "approved", steps: 0, remainingCriteria: [] });
    } };
    const f = fixture(agent);
    f.attach("desktop");
    f.attach("phone");
    await vi.waitFor(() => expect(f.mounted).toHaveLength(2));
    const [desktop, phone] = f.mounted;
    const turn = desktop!.services.session.submit("review this work");
    f.manager.receive({ type: "view-input", clientId: "phone", data: Buffer.from("another private draft").toString("base64") });
    await vi.waitFor(() => expect(desktop!.services.overlay.getState().kind).toBe("confirm"));
    expect(phone!.services.overlay.isOpen()).toBe(false);
    desktop!.services.overlay.answerConfirm(true);
    await turn;
  });

  it("shows agent questions on the attached terminal that submitted the turn", async () => {
    const request = { questions: [{ question: "Which store?", options: [{ label: "Postgres" }, { label: "Redis" }], multiSelect: false }] };
    const agent: AgentPort = { async runTurn(_request, handlers) {
      const answers = await handlers.askUser!(request);
      expect(answers).toEqual([{ selected: ["Redis"] }]);
      return createTurnOutcome({ status: "succeeded", answer: "answered", steps: 0, remainingCriteria: [] });
    } };
    const f = fixture(agent);
    f.attach("desktop");
    f.attach("phone");
    await vi.waitFor(() => expect(f.mounted).toHaveLength(2));
    const [desktop, phone] = f.mounted;
    const turn = desktop!.services.session.submit("ask me");
    await vi.waitFor(() => expect(desktop!.services.overlay.getState().kind).toBe("question"));
    expect(phone!.services.overlay.isOpen()).toBe(false);
    expect(f.shared.overlay.isOpen()).toBe(false);
    desktop!.services.overlay.answerQuestions([{ selected: ["Redis"] }]);
    await turn;
  });

  it("drops cancelled questions with no terminal and resumes the next one after reattachment", async () => {
    const f = fixture();
    const controller = new AbortController();
    const questions = [{ question: "Which store?", options: [{ label: "Redis" }], multiSelect: false }];
    const first = f.manager.askUser({ questions, signal: controller.signal });
    const next = f.manager.askUser({ questions, requester: { number: 4, title: "Docs" } });
    await Promise.resolve();
    controller.abort();
    await expect(first).resolves.toBeUndefined();
    f.attach("laptop");
    await vi.waitFor(() => expect(f.mounted[0]?.services.overlay.getState()).toMatchObject({ kind: "question", request: { requester: { number: 4 } } }));
    f.manager.receive({ type: "view-detach", clientId: "laptop" });
    f.attach("phone");
    await vi.waitFor(() => expect(f.mounted[1]?.services.overlay.getState()).toMatchObject({ kind: "question", request: { requester: { number: 4 } } }));
    f.mounted[1]!.services.overlay.answerQuestions([{ selected: ["Redis"] }]);
    await expect(next).resolves.toEqual([{ selected: ["Redis"] }]);
  });

  it("cancels a worker password request waiting behind a pager without surfacing it later", async () => {
    const f = fixture();
    f.attach("desktop");
    await vi.waitFor(() => expect(f.mounted).toHaveLength(1));
    const { overlay, session } = f.mounted[0]!.services;
    overlay.openPager("Readme", "Documentation");
    const pending = f.manager.requestSecret({ title: "Administrator access", prompt: "Password", requester: { number: 3, title: "Build" } });
    await Promise.resolve();
    session.abort();
    await expect(pending).resolves.toBeUndefined();
    expect(overlay.getState().kind).toBe("pager");
    overlay.close();
    const next = f.manager.askUser({ questions: [{ question: "Which?", options: [{ label: "A" }], multiSelect: false }] });
    await vi.waitFor(() => expect(overlay.getState().kind).toBe("question"));
    overlay.answerQuestions(undefined);
    await expect(next).resolves.toBeUndefined();
  });

  it("keeps unanswered requests pending across zero attachments and cancels them on shutdown", async () => {
    const f = fixture();
    let settled = false;
    const answer = f.manager.ask((view) => view.overlay.openConfirm({ kind: "tool", prompt: "Approve?" }), false).then((value) => { settled = true; return value; });
    await Promise.resolve();
    expect(settled).toBe(false);
    f.attach("phone", 38, 20);
    await vi.waitFor(() => expect(f.mounted[0]?.services.overlay.getState().kind).toBe("confirm"));
    await f.manager.dispose();
    await expect(answer).resolves.toBe(false);
  });

  it("preserves ordered buffered Unicode input while a renderer is starting", async () => {
    const f = fixture();
    f.attach("phone", 38, 20);
    const input = Buffer.from("retained_界_🙂\n".repeat(10_000));
    for (let offset = 0; offset < input.length; offset += 32 * 1024) f.manager.receive({ type: "view-input", clientId: "phone", data: input.subarray(offset, offset + 32 * 1024).toString("base64") });
    await vi.waitFor(() => expect(Buffer.concat(f.mounted[0]!.input)).toEqual(input));
    expect(f.bridge.closeView).not.toHaveBeenCalled();
  });

  it("dismisses shared notices in every view while preserving private notices", async () => {
    const f = fixture();
    f.attach("desktop");
    f.attach("phone");
    await vi.waitFor(() => expect(f.mounted).toHaveLength(2));
    const [desktop, phone] = f.mounted;
    const id = f.shared.toast.show("Shared work waiting", { sticky: true, key: "waiting" });
    desktop!.services.toast.show("Private desktop notice", { sticky: true });
    expect(phone!.services.toast.getToasts().map((toast) => toast.message)).toEqual(["Shared work waiting"]);
    f.shared.toast.dismiss(id);
    expect(phone!.services.toast.getToasts()).toEqual([]);
    expect(desktop!.services.toast.getToasts().map((toast) => toast.message)).toEqual(["Private desktop notice"]);
  });

  it("waits for an already detached renderer before completing backend shutdown", async () => {
    const f = fixture();
    f.attach("desktop");
    await vi.waitFor(() => expect(f.mounted).toHaveLength(1));
    let finish: () => void;
    const destroyed = new Promise<void>((resolve) => { finish = resolve; });
    f.mounted[0]!.dispose.mockImplementation(() => destroyed);
    const detached = f.manager.detach("desktop");
    const shutdown = f.manager.dispose();
    let completed = false;
    void shutdown.then(() => { completed = true; });
    await Promise.resolve();
    expect(completed).toBe(false);
    expect(f.manager.dispose()).toBe(shutdown);
    finish!();
    await Promise.all([detached, shutdown]);
    expect(completed).toBe(true);
  });
});
