import { describe, expect, it } from "vitest";
import { shellFilesystemEffects } from "../../src/safety/shell-filesystem-effects.js";
import { permissionShellSyntax } from "../../src/safety/shell-permission-words.js";

const cwd = "/work/project";

function effects(command: string) {
  return shellFilesystemEffects(command, cwd, 0, { windowsShell: false });
}

function writes(command: string): string[] {
  return effects(command).writes.map((target) => target.path);
}

function deletes(command: string): string[] {
  return effects(command).deletes.map((target) => target.path);
}

const SESSION_LOG_HEREDOCS = [
  "python3 - <<'EOF'\nimport sys\nif len(sys.argv) > 12:\n    print('many')\nEOF",
  "python3 - <<'EOF'\nscore = 9\nif score >= 7:\n    print(score)\nEOF",
  "python3 - <<'EOF'\nscore = 9\nprint(score >=7)\nEOF",
  "python3 - <<'EOF'\nfor n in range(3):\n    if n > 0:\n        print(n)\nEOF",
  "node - <<'EOF'\nconst double = (x) => {\n  return x * 2;\n};\nconsole.log(double(2));\nEOF",
];

describe("heredoc bodies in shell permission parsing", () => {
  it.each(SESSION_LOG_HEREDOCS)("reports no writes for script text in %j", (command) => {
    expect(writes(command)).toEqual([]);
  });

  it("keeps the redirect on the heredoc command line", () => {
    expect(writes("cat <<EOF > out.txt\nhello > world\nEOF")).toEqual(["out.txt"]);
  });

  it("still reports a delete inside a heredoc run by a shell", () => {
    expect(deletes("bash <<'EOF'\nrm -rf build\nEOF")).toContain("build");
  });

  it("still reports a delete inside a heredoc piped into a shell", () => {
    expect(deletes("cat <<EOF | sh\nrm -rf x\nEOF")).toContain("x");
    expect(effects("cat <<EOF | sh\nrm -rf x\nEOF").uncertainDelete).toBe(true);
  });

  it("still reports a delete inside a heredoc sent over ssh", () => {
    expect(deletes("ssh host <<'EOF'\nrm -rf /tmp/old\nEOF")).toContain("/tmp/old");
  });

  it("ends a <<- body at a tab-indented terminator", () => {
    expect(writes("cat <<-EOF > out.txt\n\tvalue > 3\n\tEOF\necho done > done.txt")).toEqual(["out.txt", "done.txt"]);
  });

  it("reads two heredoc bodies queued on one line in order", () => {
    const command = "cat <<A > a.txt; cat <<B > b.txt\nx > 1\nA\ny > 2\nB\ntouch c.txt";
    expect(writes(command)).toEqual(["a.txt", "b.txt", "c.txt"]);
    expect(permissionShellSyntax(command).segments.map((segment) => segment.heredoc)).toEqual(["x > 1", "y > 2", undefined]);
  });

  it("marks an unterminated heredoc uncertain and keeps its text as data", () => {
    const syntax = permissionShellSyntax("cat <<EOF\nline > x");
    expect(syntax.uncertain).toBe(true);
    expect(syntax.segments).toHaveLength(1);
    expect(syntax.segments[0]?.heredoc).toBe("line > x");
    expect(writes("cat <<EOF\nline > x")).toEqual([]);
  });

  it("treats a here-string as data on its own line", () => {
    expect(writes('cat <<<"a > b"')).toEqual([]);
    expect(writes("cat <<< word > out.txt")).toEqual(["out.txt"]);
    expect(deletes("cat <<< word\nrm -rf gone")).toEqual(["gone"]);
  });

  it("starts the body after a comment on the heredoc line", () => {
    expect(writes("cat <<EOF # note\nbody > x\nEOF")).toEqual([]);
  });

  it("keeps heredoc commands uncertain for read-only and permission checks", () => {
    expect(permissionShellSyntax("cat <<'EOF'\nhello\nEOF").uncertain).toBe(true);
    expect(effects("cat <<'EOF'\nhello\nEOF").filesystemOnly).toBe(false);
  });

  it("keeps lexing each line as a command for cmd.exe, which has no heredocs", () => {
    const syntax = permissionShellSyntax("type a <<EOF\nx > y\nEOF", { windowsShell: true });
    expect(syntax.segments).toHaveLength(3);
    expect(syntax.segments.every((segment) => segment.heredoc === undefined)).toBe(true);
  });
});
