import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveSubagentStrategy } from "../../src/agent/subagents/strategy.js";
import { orchestrationContext, subagentWriteOwner } from "../../src/agent/subagents/tools.js";
import type { SubagentManager } from "../../src/agent/subagents/manager.js";
import type { SubagentRun } from "../../src/agent/subagents/types.js";

const main = { provider: "anthropic" as const, model: "claude-sonnet-4-5" };
const chain = (provider: string, model: string) => ({ subagentModels: { entries: [{ provider, model }], activeIndex: 0 }, customProviders: [] });

describe("subagent orchestration strategy", () => {
  it("is peer when subagents inherit the session model", () => {
    expect(resolveSubagentStrategy(main, { customProviders: [] })).toMatchObject({ strategy: "peer", reason: "inherited", route: main });
  });

  it("is peer for the same model behind another provider's naming", () => {
    expect(resolveSubagentStrategy(main, chain("openrouter", "anthropic/claude-sonnet-4.5"))).toMatchObject({ strategy: "peer", reason: "same-model" });
  });

  it("is tiered for a different subagent model", () => {
    expect(resolveSubagentStrategy(main, chain("anthropic", "claude-haiku-4-5"))).toMatchObject({ strategy: "tiered", reason: "different-model" });
  });

  it("honors an explicit override", () => {
    expect(resolveSubagentStrategy(main, { ...chain("anthropic", "claude-haiku-4-5"), subagentStrategy: "peer" })).toMatchObject({ strategy: "peer", reason: "override" });
    expect(resolveSubagentStrategy(main, { customProviders: [], subagentStrategy: "tiered" })).toMatchObject({ strategy: "tiered", reason: "override" });
  });

  it("names the strategy in a short request-context line", () => {
    expect(orchestrationContext(false)).toContain("ORCHESTRATION: OFF");
    expect(orchestrationContext(true, resolveSubagentStrategy(main, { customProviders: [] }))).toMatch(/^ORCHESTRATION: ON · STRATEGY: PEER/);
    expect(orchestrationContext(true, resolveSubagentStrategy(main, chain("anthropic", "claude-haiku-4-5")))).toMatch(/STRATEGY: TIERED[\s\S]*anthropic\/claude-haiku-4-5/);
  });
});

describe("parent write ownership guard", () => {
  const owner = { id: "child", title: "Auth" } as SubagentRun;
  const manager = { ownerOf: (path: string) => (path.includes(`${join("src", "auth")}`) ? owner : undefined) } as unknown as SubagentManager;

  it("blocks parent mutations inside a running child's scope", () => {
    expect(subagentWriteOwner(manager, { name: "fs.edit", args: { path: join(process.cwd(), "src/auth/login.ts") } })).toBe(owner);
    expect(subagentWriteOwner(manager, { name: "fs.writeMany", args: { files: [{ path: "src/db.ts" }, { path: "src/auth/x.ts" }] } })).toBe(owner);
  });

  it("ignores reads and unowned paths", () => {
    expect(subagentWriteOwner(manager, { name: "fs.read", args: { path: "src/auth/login.ts" } })).toBeUndefined();
    expect(subagentWriteOwner(manager, { name: "fs.write", args: { path: "src/db.ts" } })).toBeUndefined();
  });
});
