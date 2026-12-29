import { describe, expect, it } from "vitest";
import { composerPlaceholder } from "../../../src/ui-core/composer/composer-placeholder.js";

const base = {
  phase: "idle" as const,
  width: 80,
  newlineLabel: "Shift+Enter newline",
  unicode: true,
};

describe("composerPlaceholder", () => {
  it("omits the identity switch hint when the switcher is hidden", () => {
    const placeholder = composerPlaceholder(base);
    expect(placeholder).toBe("ask anything · @ file or folder · Shift+Enter newline · ⇧⇥ mode");
    expect(placeholder).not.toContain("ctrl+I");
  });

  it("addresses the agent in view and leaves out the main agent's mode switch", () => {
    expect(composerPlaceholder({ ...base, subagent: true })).toBe("message this agent · @ file or folder · Shift+Enter newline");
  });

  it("shows the identity switch hint right after the prompt when provided", () => {
    const placeholder = composerPlaceholder({ ...base, identitySwitchHint: "ctrl+I:Hacker" });
    expect(placeholder).toBe(
      "ask anything · ctrl+I:Hacker · @ file or folder · Shift+Enter newline · ⇧⇥ mode",
    );
  });

  it("keeps the identity hint while dropping trailing hints whole on narrow widths", () => {
    const placeholder = composerPlaceholder({
      ...base,
      width: 46,
      identitySwitchHint: "ctrl+I:Developer",
    });
    expect(placeholder).toBe("ask anything · ctrl+I:Developer");
  });

  it("never shows the hint while input is suspended or running", () => {
    expect(composerPlaceholder({
      ...base,
      phase: "suspended",
      identitySwitchHint: "ctrl+I:Hacker",
    })).toBe("input locked");
    expect(composerPlaceholder({
      ...base,
      phase: "running",
      identitySwitchHint: "ctrl+I:Hacker",
    })).toBe("type to steer a message…");
  });
});
