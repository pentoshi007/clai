import { describe, expect, it } from "vitest";
import { panelFrameRows } from "../../../src/classic/panels/panel-frame.js";
import {
  sanitizeSecretInput,
  secretInitialState,
  secretKey,
  secretPaste,
  secretRowsWanted,
  secretView,
} from "../../../src/classic/panels/secret-panel.js";
import { plainText } from "../../../src/classic/render/ansi-text.js";
import { colorInk, createHarness, ink, rowsOf } from "./harness.js";

const REQUEST = { title: "sudo password", prompt: "sudo password required for: nmap -sV 10.0.0.1" };

function typed(value: string) {
  let state = secretInitialState();
  for (const char of value) {
    state = secretKey({ state, chord: char, text: char }).state;
  }
  return state;
}

function render(state = secretInitialState(), request = REQUEST) {
  const frame = secretView({ ink, columns: 80, rows: 5, request, state });
  return { frame, rows: rowsOf(panelFrameRows(frame).rows) };
}

describe("secret rows", () => {
  it("grows for long prompts and always keeps the input visible", async () => {
    const request = { title: "MCP sign-in", prompt: `Open this link:\nhttps://example.test/?${"a".repeat(500)}\nPaste the result.` };
    expect(secretRowsWanted(request, 80)).toBeGreaterThan(9);
    const frame = secretView({ ink, columns: 80, rows: 5, request, state: typed("value") });
    expect(rowsOf(panelFrameRows(frame).rows).join("\n")).toContain("❯ •••••");
    const harness = createHarness();
    const pending = harness.overlay.openSecret(request);
    expect(harness.panels.rowsWanted()).toBeGreaterThan(9);
    harness.press("escape");
    expect(await pending).toBeUndefined();
  });

  it("runs request actions without closing the prompt", async () => {
    let copied = 0;
    const harness = createHarness();
    const pending = harness.overlay.openSecret({ ...REQUEST, actions: [{ chord: "ctrl+y", hint: "ctrl+Y copy link", run: () => { copied += 1; } }] });
    harness.press("ctrl+y");
    expect(copied).toBe(1);
    expect(harness.overlay.getState().kind).toBe("secret");
    harness.press("escape");
    await pending;
  });

  it("uses the secret accent border and the lock title", () => {
    const { frame } = render();
    expect(frame.borderColor).toBe("secretAccent");
    expect(frame.titlePlate).toBe("secretAccent");
    expect(frame.hintColor).toBe("cyan");
    expect(frame.title).toBe("🔒 sudo password");
    expect(frame.hints).toEqual(["⏎ submit", "esc cancel"]);
    const colored = panelFrameRows(secretView({ ink: colorInk, columns: 80, rows: 5, request: REQUEST, state: secretInitialState("pw") })).rows;
    expect(colored[1]).toContain(colorInk.fg("foreground", "sudo password required for: nmap -sV 10.0.0.1"));
    expect(colored[2]).toContain(colorInk.fg("foreground", "••"));
  });

  it("renders the prompt and a bullet mask", () => {
    const { rows } = render(typed("hunter2"));
    expect(rows[1]).toContain("sudo password required for: nmap -sV 10.0.0.1");
    expect(rows[2]).toContain("❯ •••••••");
  });

  it("never renders the plaintext for a masked request", () => {
    const frame = panelFrameRows(render(typed("hunter2")).frame).rows.join("\n");
    expect(frame).not.toContain("hunter2");
    expect(plainText(frame)).not.toContain("hunter2");
  });

  it("shows the value for reveal requests", () => {
    const { rows } = render(typed("https://api.example.com"), {
      title: "Modal endpoint",
      prompt: "endpoint URL",
      reveal: true,
    });
    expect(rows[2]).toContain("https://api.example.com");
  });

  it("always renders a caret at the input position", () => {
    expect(render(typed("hunter2")).rows[2]).toContain("•••••••▎");
    expect(
      render(typed("https://api.example.com"), {
        title: "Modal endpoint",
        prompt: "endpoint URL",
        reveal: true,
      }).rows[2],
    ).toContain("https://api.example.com▎");
    expect(render().rows[2]).toContain("❯ ▎");
  });

  it("seeds a revealed input from the shared request initial value", () => {
    const seeded = secretInitialState("{}");
    expect(seeded.buffer.reveal()).toBe("{}");
    expect(seeded.cursor).toBe(2);
    const { rows } = render(seeded, {
      title: "Add MCP server",
      prompt: "one server JSON",
      reveal: true,
      initialValue: "{}",
    });
    expect(rows[2]).toContain("❯ {}");

    const harness = createHarness();
    void harness.overlay.openSecret({
      title: "Add MCP server",
      prompt: "one server JSON",
      reveal: true,
      initialValue: "{}",
    });
    expect(harness.panels.getSnapshot().secret.buffer.reveal()).toBe("{}");
    expect(harness.panels.getSnapshot().secret.cursor).toBe(2);
  });
});

describe("secret keys", () => {
  it("keeps the value only in the buffer", () => {
    const state = typed("abc");
    expect(state.buffer.reveal()).toBe("abc");
    expect(String(state.buffer)).toBe("•••");
    expect(JSON.stringify({ secret: state.buffer })).toBe('{"secret":"•••"}');
    expect(JSON.stringify(state)).not.toContain("abc");
  });

  it("deletes backward and clears with ctrl+u", () => {
    let state = typed("abcd");
    state = secretKey({ state, chord: "backspace" }).state;
    expect(state.buffer.masked()).toBe("•••");
    state = secretKey({ state, chord: "ctrl+u" }).state;
    expect(state.buffer.length).toBe(0);
  });

  it("strips escapes and newlines from pasted bytes", () => {
    expect(sanitizeSecretInput("\u001b[31mpass\u001b[0m\nword\r\n")).toBe("password");
    const state = secretPaste(secretInitialState(), "\u001b[31msecret\u001b[0m\n");
    expect(state.buffer.reveal()).toBe("secret");
  });

  it("submits the plaintext exactly once and clears on cancel", async () => {
    const harness = createHarness();
    const answer = harness.overlay.openSecret(REQUEST);
    harness.press("p", "p");
    harness.press("w", "w");
    harness.press("enter");
    await expect(answer).resolves.toBe("pw");

    const cancelled = createHarness();
    const second = cancelled.overlay.openSecret(REQUEST);
    cancelled.press("x", "x");
    cancelled.press("escape");
    await expect(second).resolves.toBeUndefined();
  });

  it("swallows unmapped chords rather than leaking them to the router", () => {
    const harness = createHarness();
    void harness.overlay.openSecret(REQUEST);
    expect(harness.press("ctrl+g")).toBe(true);
  });

  it("routes a paste into the buffer, never into the transcript", () => {
    const harness = createHarness();
    void harness.overlay.openSecret(REQUEST);
    expect(harness.handlePasteThroughPanels("s3cr3t")).toBe(true);
    expect(harness.panels.getSnapshot().secret.buffer.reveal()).toBe("s3cr3t");
    expect(JSON.stringify(harness.panels.getSnapshot())).not.toContain("s3cr3t");
  });
});

describe("secret cursor editing", () => {
  it("moves the caret with arrows, home, and end", () => {
    let state = typed("abcd");
    state = secretKey({ state, chord: "left" }).state;
    state = secretKey({ state, chord: "left" }).state;
    expect(state.cursor).toBe(2);
    state = secretKey({ state, chord: "right" }).state;
    expect(state.cursor).toBe(3);
    state = secretKey({ state, chord: "home" }).state;
    expect(state.cursor).toBe(0);
    state = secretKey({ state, chord: "end" }).state;
    expect(state.cursor).toBe(4);
    for (let i = 0; i < 6; i += 1) {
      state = secretKey({ state, chord: "left" }).state;
    }
    expect(state.cursor).toBe(0);
    state = secretKey({ state, chord: "right" }).state;
    state = secretKey({ state, chord: "right" }).state;
    state = secretKey({ state, chord: "right" }).state;
    state = secretKey({ state, chord: "right" }).state;
    state = secretKey({ state, chord: "right" }).state;
    expect(state.cursor).toBe(4);
  });

  it("deletes from the middle with backspace and delete", () => {
    let state = typed("abcd");
    state = secretKey({ state, chord: "left" }).state;
    state = secretKey({ state, chord: "left" }).state;
    state = secretKey({ state, chord: "backspace" }).state;
    expect(state.buffer.reveal()).toBe("acd");
    expect(state.cursor).toBe(1);
    state = secretKey({ state, chord: "delete" }).state;
    expect(state.buffer.reveal()).toBe("ad");
    expect(state.cursor).toBe(1);
    state = secretKey({ state, chord: "delete" }).state;
    expect(state.buffer.reveal()).toBe("a");
    state = secretKey({ state, chord: "delete" }).state;
    expect(state.buffer.reveal()).toBe("a");
    state = secretKey({ state, chord: "backspace" }).state;
    state = secretKey({ state, chord: "backspace" }).state;
    expect(state.buffer.reveal()).toBe("");
    expect(state.cursor).toBe(0);
  });

  it("inserts at the cursor, not at the end", () => {
    let state = typed("ad");
    state = secretKey({ state, chord: "home" }).state;
    state = secretKey({ state, chord: "right" }).state;
    state = secretKey({ state, chord: "x", text: "x" }).state;
    expect(state.buffer.reveal()).toBe("axd");
    expect(state.cursor).toBe(2);
    state = secretPaste(state, "XY");
    expect(state.buffer.reveal()).toBe("axXYd");
    expect(state.cursor).toBe(4);
  });

  it("renders the caret at the cursor position", () => {
    let state = typed("abcdef");
    state = secretKey({ state, chord: "left" }).state;
    state = secretKey({ state, chord: "left" }).state;
    state = secretKey({ state, chord: "left" }).state;
    expect(render(state).rows[2]).toContain("•••▎•••");
    expect(
      render(state, { title: "Modal endpoint", prompt: "endpoint URL", reveal: true }).rows[2],
    ).toContain("abc▎def");
  });

  it("keeps the caret visible when the value overflows the field", () => {
    const long = `${"a".repeat(70)}TAIL`;
    let state = typed(long);
    const endView = render(state, {
      title: "Modal endpoint",
      prompt: "endpoint URL",
      reveal: true,
    });
    expect(endView.rows[2]).toContain("…");
    expect(endView.rows[2]).toContain("TAIL▎");
    state = secretKey({ state, chord: "home" }).state;
    const homeView = render(state, {
      title: "Modal endpoint",
      prompt: "endpoint URL",
      reveal: true,
    });
    expect(homeView.rows[2]).toContain("❯ ▎aaa");
    expect(homeView.rows[2]).toContain("T…");
  });
});


describe("secret operation review", () => {
  it("advertises the review shortcut with a hint instead of a password character", () => {
    const { frame, rows } = render(secretInitialState(), {
      ...REQUEST,
      review: { title: "Review operation", body: "sudo complete command" },
    });
    expect(frame.hints).toEqual(["⏎ submit", "ctrl+O view operation", "esc cancel"]);
    expect(rows.join("\n")).toContain("ctrl+O view operation");
    expect(render().frame.hints).toEqual(["⏎ submit", "esc cancel"]);
  });

  it("uses ctrl+o without stealing v as a password character and preserves the draft", async () => {
    const harness = createHarness();
    const answer = harness.overlay.openSecret({
      ...REQUEST,
      review: { title: "Review operation", body: "sudo full command" },
    });
    harness.press("v", "v");
    harness.press("a", "a");
    harness.press("l", "l");
    harness.press("left");
    const before = harness.panels.getSnapshot().secret;

    expect(harness.press("ctrl+o")).toBe(true);
    const pager = harness.overlay.getState();
    expect(pager.kind).toBe("pager");
    if (pager.kind === "pager") expect(pager.body).not.toContain("val");
    harness.overlay.close();

    const restored = harness.panels.getSnapshot().secret;
    expect(restored.buffer.reveal()).toBe(before.buffer.reveal());
    expect(restored.cursor).toBe(before.cursor);
    harness.press("enter");
    await expect(answer).resolves.toBe("val");
  });
});
