import { describe, expect, it } from "vitest";
import { ResearchEvidence, researchReadIdentity } from "../../src/agent/subagents/research-evidence.js";

const root = "/home/ubuntu/projects/opencode";
const target = "packages/cli-rs/crates/tui/src --include=*.rs";
const search = (command: string, cwd = root) => researchReadIdentity({ name: "shell.exec", args: { cwd, command } });
const hit = "packages/cli-rs/crates/tui/src/plugins/sidebar_context.rs:159:/// Context usage";
const result = (output: string) => ({ ok: true, output });

describe("research search memory", () => {
  it("recognizes the observed cd/grep/glob/head sequence without merging distinct search scopes", () => {
    const memory = new ResearchEvidence();
    const base = `grep -rn "context_usage\\|contextUsage" ${target} | head -30`;
    const first = search(`cd ${root} && ${base}`, "/home/ubuntu");
    const batch = search(`${base}; grep -rn "contextUsage" ${target} | head -30`);
    memory.observe(first, result(hit));
    expect(memory.reuse(search(base))?.output).toContain(hit);
    expect(memory.reuse(batch)).toBeUndefined();
    expect(memory.observe(batch, result(hit)).output).toContain("already returned");
    const newHit = "packages/lib.rs:17: contextUsage";
    const broader = search(base.replace("-30", "-90"));
    expect(memory.observe(broader, result(`${hit}\n${newHit}`)).output).toContain(newHit);
    const otherRoot = search(base, "/other/checkout");
    expect(memory.reuse(otherRoot)).toBeUndefined();
    expect(memory.observe(otherRoot, result(hit)).output).toBe(hit);
  });

  it("retains a real no-match result but never caches transport or syntax failures", () => {
    const memory = new ResearchEvidence();
    const read = search("rg -n missing src");
    memory.observe(read, { ok: false, exitCode: 2, output: "permission denied" });
    expect(memory.reuse(read)).toBeUndefined();
    memory.observe(read, { ok: false, exitCode: 1, output: "" });
    expect(memory.reuse(read)?.output).toContain("No matches for this search in its specified scope");
    const other = search("rg -n missing test");
    expect(memory.reuse(other)).toBeUndefined();
    expect(memory.observe(other, result("(no output)")).output).toBe("(no output)");
  });

  it("does not suppress commands with side effects or discard mixed diagnostic output", () => {
    const memory = new ResearchEvidence();
    expect(search("rg key; npm run build")).toBeUndefined();
    expect(search("rg key src > hits.txt")).toBeUndefined();
    const read = search("rg -n key src");
    memory.observe(read, result(hit));
    const mixed = result(`${hit}\nPermission denied reading another file`);
    const broader = search("rg -n key .");
    expect(memory.observe(broader, mixed)).toEqual(mixed);
    expect(memory.reuse(broader)).toBeUndefined();
    expect(search("grep -rn key --include=*.ts; npm run build")).toBeUndefined();
    expect(search("grep -rn key --include=$FILTER src")).toBeUndefined();
    expect(search("cd - && rg key src")).toBeUndefined();
  });
});
