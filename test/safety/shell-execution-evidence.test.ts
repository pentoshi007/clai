import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { childCommandRefusal, rewritingGitSubcommand } from "../../src/agent/subagents/child-shell-policy.js";
import { commandContainsNetworkScanner } from "../../src/safety/classifier.js";
import { engagementActionsForToolCall } from "../../src/safety/engagement-policy.js";
import { shellFilesystemEffects } from "../../src/safety/shell-filesystem-effects.js";
import { permissionShellSyntax } from "../../src/safety/shell-permission-words.js";

const cwd = resolve("project");
const owner = { id: "worker", session: "session", title: "owner" };
const posix = { windowsShell: false };
const effects = (command: string) => shellFilesystemEffects(command, cwd, 0, posix);
const actions = (command: string) => engagementActionsForToolCall({ name: "shell.exec", args: { command } });

function refused(command: string, windowsShell = false) {
  return childCommandRefusal(command, {
    cwd, windowsShell, isolation: "shared",
    ownerOf: path => path === resolve(cwd, "run", "owned") ? owner : undefined,
  });
}

describe("shell evidence shared by permissions and workers", () => {
  it.each([
    "cd run && cat <<END > owned # heading\nx\nEND",
    "cd run && cat <<END > owned\nx\nEND\n\n# trailing note\n",
    "cd run && cat <<END > owned\nCDPATH=ignored\nEND",
    'cd run && echo "$(touch owned)"',
    "cd run && bash <<< 'touch owned'",
    "cd run && cat <<A <<B\n$(touch owned)\nA\nhello\nB",
  ])("protects a literal claimed output: %s", command => {
    expect(refused(command)).toContain("owned");
  });

  it("does not invent a directory from an expansion or incomplete input", () => {
    for (const command of ["cd dir{a,b} && cat > x", "cat <<END > note", "cat <<", "cd run\ntouch x", "CDPATH=elsewhere cd run && touch x"]) {
      expect(effects(command).finalCwd, command).toBeUndefined();
    }
    expect(effects("cd 'dir{a,b}' && touch x").finalCwd).toBe(resolve(cwd, "dir{a,b}"));
    expect(effects("cd run && mkdir -p d/{a,b}").finalCwd).toBe(resolve(cwd, "run"));
  });

  it("distinguishes cmd.exe redirects and quoted shell data", () => {
    expect(refused('cd run && echo hello > "owned"', true)).toContain("owned");
    expect(refused('cd run && echo "$(touch owned)"', true)).toBeUndefined();
    expect(refused("cd run && echo '$(touch owned)' ")).toBeUndefined();
    expect(refused("cd run && cat <<'A' <<B\n$(touch owned)\nA\nhello\nB")).toBeUndefined();
    expect(rewritingGitSubcommand('echo "$(git restore .)"', false)).toBe("restore");
    expect(rewritingGitSubcommand('echo "$(git restore .)"', true)).toBeUndefined();
  });
});

describe("inline scripts and argument boundaries", () => {

  it.each(["bash helper.sh -c", "bash -- -c", "bash -C", "bash -s -- -c", "sh -n -c"])("does not execute a data argument to %s", prefix => {
    expect(rewritingGitSubcommand(`${prefix} 'git restore .'`, false)).toBeUndefined();
    expect(refused(`cd run && ${prefix} 'touch owned'`)).toBeUndefined();
  });

  it("treats PowerShell script parameters as data but follows inline Windows commands", () => {
    expect(rewritingGitSubcommand('pwsh -File demo.ps1 -c "git restore ."', true)).toBeUndefined();
    expect(rewritingGitSubcommand('pwsh demo.ps1 -Command "git restore ."', true)).toBeUndefined();
    expect(rewritingGitSubcommand('pwsh -NoProfile -Command "git restore ."', true)).toBe("restore");
    expect(rewritingGitSubcommand('cmd.exe /d /C "git restore ."', true)).toBe("restore");
  });

  it("distinguishes shell options, script input and syntax-only inspection", () => {
    expect(rewritingGitSubcommand("bash -c -- 'git restore .'", false)).toBe("restore");
    expect(refused("cd run && bash -o pipefail -ec 'touch owned'")).toContain("owned");
    expect(refused("cd run && bash -O extglob <<'END'\ntouch owned\nEND")).toContain("owned");
    expect(refused("cd run && bash -n <<'END'\ntouch owned\nEND")).toBeUndefined();
  });

  it("records literal eval effects without inferring a directory from dynamic input", () => {
    expect(refused("cd run && eval 'touch owned'")).toContain("owned");
    expect(refused("cd run && eval 'echo touch owned'")).toBeUndefined();
    expect(effects('eval "$script" && touch owned').finalCwd).toBeUndefined();
    expect(effects("eval 'cd somewhere' && touch owned").finalCwd).toBeUndefined();
  });

  it("iterates nested expansions once per level", () => {
    const nested = "$(echo ".repeat(24) + "$(touch x)" + ")".repeat(24);
    const segment = permissionShellSyntax(`cat <<END\n${nested}\nEND`).segments[0];
    expect(segment?.heredocSubstitutions).toEqual([nested.slice(2, -1)]);
    expect(effects(`echo "$(echo $(touch x))"`).writes.map(write => write.path)).toEqual(["x"]);
    expect(effects('echo "\\$(touch x) $HOME"').writes).toEqual([]);
  });
});

describe.skipIf(process.platform === "win32")("POSIX command and data boundaries", () => {
  it.each([
    "eval 'echo nmap later'", 'echo nmap; "$EDITOR" file', "cat <<'A' <<B\n$(nmap)\nA\nhello\nB",
    'echo "\\$(nmap) $HOME"', "tool=nmap; tool=echo; $tool", "for tool in nmap; do echo $tool; done",
  ])("does not grant executable meaning to data: %s", command => {
    expect(commandContainsNetworkScanner(command)).toBe(false);
  });

  it.each([
    'tool=nmap; "$tool"', 'echo hi > "$(nmap)"', "bash <<< 'nmap'", 'bash -c "nmap $arg"',
    'for tool in git nmap; do "$tool"; done', 'eval "nmap"', 'nmap -v', 'echo "$(echo $(nmap))"',
  ])("recognizes an executing command: %s", command => {
    expect(commandContainsNetworkScanner(command)).toBe(true);
  });

  it("does not use documentation data as an engagement target", () => {
    expect(actions("cat <<'END' > notes\nhttps://docs.example.test\nEND")).toEqual([]);
    expect(actions("cat <<'END'\nnmap notes.md\nEND")).toEqual([]);
    expect(actions("cat <<END\n$(curl https://listed.test/)\nEND")[0]?.target).toBe("listed.test");
    expect(actions("cat <<'END' | sh\ncurl https://listed.test/\nEND")[0]?.target).toBe("listed.test");
    expect(actions("cat <<'END'\nhttps://docs.example.test\nEND\ncurl https://listed.test/").map(action => action.target)).toEqual(["listed.test"]);
  });
});
