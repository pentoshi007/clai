import { describe, expect, it } from "vitest";
import { composerEffortLabel, formatComposerMeta } from "../../src/ui-core/composer/composer-meta.js";

describe("composerEffortLabel", () => {
  it("names ultra in the composer meta while ultra effort is on", () => {
    const effort = composerEffortLabel("openrouter", "example/model", { enabled: true, effort: "max", ultra: true });
    expect(effort).toBe("ultra");
    expect(formatComposerMeta("openrouter", "example/model", "default", effort)).toContain("example/model(ultra)");
  });

  it("drops ultra once thinking is turned off", () => {
    expect(composerEffortLabel("openrouter", "example/model", { enabled: false, effort: "max", ultra: true })).not.toBe("ultra");
  });

  it("keeps the resolved effort when ultra is off", () => {
    expect(composerEffortLabel("openrouter", "example/model", { enabled: true, effort: "high" })).not.toBe("ultra");
  });
});
