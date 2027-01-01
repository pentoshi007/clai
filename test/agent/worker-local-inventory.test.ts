import { describe, expect, it } from "vitest";
import { isWorkerInspection } from "../../src/agent/subagents/inspection.js";
import { isPentestToolCall } from "../../src/safety/classifier.js";
import { isLocalInventory } from "../../src/safety/local-inventory.js";
import { shellFilesystemEffects } from "../../src/safety/shell-filesystem-effects.js";
import { resolve } from "node:path";

describe("worker inventory and cwd classification", () => {
  it.each([
    "command -v nmap",
    "which git nmap node 2>/dev/null",
    'set -x; pwd; ls -la shared 2>&1; echo ---; for t in git nmap node; do command -v "$t" || true; done',
  ])("recognizes literal local inspection: %s", command => {
    const call = { name: "shell.exec", args: { command } };
    expect(isWorkerInspection(call)).toBe(true);
    expect(isPentestToolCall(call)).toBe(false);
  });

  it.each([
    "which nmap; nmap",
    "command -v nmap && nmap",
    "command -v nmap > output",
    'for t in git nmap node; do "$t"; done',
    'echo "$(command -v nmap && touch unsafe)"',
  ])("keeps non-inventory commands gated: %s", command => {
    expect(isLocalInventory(command)).toBe(false);
    expect(isPentestToolCall({ name: "shell.exec", args: { command } })).toBe(true);
  });

  it("tracks a successful cwd change across a pipeline, not across a piped cd", () => {
    const cwd = resolve("private");
    const output = shellFilesystemEffects("cd notes && cat a b | sort > merged", cwd);
    expect(output.writes[0]?.cwd).toBe(resolve(cwd, "notes"));
    expect(shellFilesystemEffects("cd notes | cat > merged", cwd).uncertainCwd).toBe(true);
    expect(shellFilesystemEffects("cd notes; cat > merged", cwd).uncertainCwd).toBe(true);
  });
});
