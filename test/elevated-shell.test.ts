import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  formatSudoStdinPassword,
  prepareElevatedBackgroundCommand,
  preparePrivilegedBackgroundArgv,
  tryRunElevatedWithoutTty,
} from "../src/tools/elevated-shell.js";
import { resetSudoSession } from "../src/tools/sudo-session.js";
import {
  getAllowInteractiveStdinInherit,
  setAllowInteractiveStdinInherit,
} from "../src/tools/shell.js";
import { resolveShell, type spawnArgv } from "../src/tools/shell.js";

const SHELL = resolveShell() ?? "sh";

// The sudo session cache is module-level: each test must start cold so its
// own requestSecret/runAuth spies observe the prompt + validation.
beforeEach(() => {
  resetSudoSession();
});

describe("formatSudoStdinPassword", () => {
  it("strips trailing newlines but keeps spaces and ends with one newline", () => {
    expect(formatSudoStdinPassword("secret")).toBe("secret\n");
    expect(formatSudoStdinPassword("secret\n")).toBe("secret\n");
    expect(formatSudoStdinPassword("secret\r\n\r\n")).toBe("secret\n");
    expect(formatSudoStdinPassword(" pass word ")).toBe(" pass word \n");
  });
});

describe("preparePrivilegedBackgroundArgv", () => {
  it("authenticates first and returns a shell:false stdin-only sudo spec", async () => {
    const secret = "background-sudo-secret";
    const authInputs: string[] = [];
    let review: { operation?: { name: string; args: Record<string, unknown> } } | undefined;
    const prepared = await preparePrivilegedBackgroundArgv(
      "nmap",
      ["-sS", "example.com"],
      {
        cwd: "/work/project",
        requestSecret: async (request) => {
          review = request;
          return secret;
        },
      },
      {
        isRoot: () => false,
        available: async () => true,
        runAuth: async (args) => {
          authInputs.push(args.stdinText ?? "");
          return { ok: true, output: "authenticated", exitCode: 0 };
        },
      },
    );

    expect(authInputs).toEqual([`${secret}\n`]);
    expect(review?.operation).toEqual({
      name: "shell.exec",
      args: {
        executable: "sudo",
        argv: ["-S", "-p", "", "nmap", "-sS", "example.com"],
        cwd: "/work/project",
      },
    });
    expect(prepared.prepared).toBe(true);
    if (prepared.prepared) {
      expect(prepared.spec).toMatchObject({
        command: "sudo",
        argv: ["-S", "-p", "", "nmap", "-sS", "example.com"],
        stdinText: `${secret}\n`,
      });
      expect(prepared.spec.display).not.toContain(secret);
    }
  });

  it("does not prepare or start after cancellation or failed authentication", async () => {
    const cancelled = await preparePrivilegedBackgroundArgv(
      "nmap",
      ["-sS", "example.com"],
      { requestSecret: async () => undefined },
      { isRoot: () => false, available: async () => true },
    );
    expect(cancelled).toMatchObject({
      prepared: false,
      result: { ok: false, exitCode: 130 },
    });

    const rejected = await preparePrivilegedBackgroundArgv(
      "nmap",
      ["-sS", "example.com"],
      { requestSecret: async () => "wrong" },
      {
        isRoot: () => false,
        available: async () => true,
        runAuth: async () => ({ ok: false, output: "Sorry, try again.", exitCode: 1 }),
      },
    );
    expect(rejected).toMatchObject({
      prepared: false,
      result: { ok: false, exitCode: 1 },
    });
    if (!rejected.prepared) expect(rejected.result.output).toMatch(/no background job was started/i);
  });
});

describe("prepareElevatedBackgroundCommand", () => {
  it("returns undefined for non-interactive commands", async () => {
    const result = await prepareElevatedBackgroundCommand("ls -la", {
      requestSecret: async () => "x",
    });
    expect(result).toBeUndefined();
  });

  it("wraps compound sudo commands as a whole in the execution shell", async () => {
    const prepared = await prepareElevatedBackgroundCommand(
      "cd /tmp && echo hi | sudo tee /root/out",
      { requestSecret: async () => "pw" },
      {
        isRoot: () => false,
        available: async () => true,
        runAuth: async () => ({ ok: true, output: "", exitCode: 0 }),
      },
    );
    expect(prepared?.prepared).toBe(true);
    if (prepared?.prepared) {
      expect(prepared.spec.command).toBe("sudo");
      expect(prepared.spec.argv).toEqual([
        "-S",
        "-p",
        "",
        SHELL,
        "-c",
        "cd /tmp && echo hi | sudo tee /root/out",
      ]);
      expect(prepared.spec.stdinText).toBe("pw\n");
    }
  });

  it("keeps the run environment across the sudo boundary of a background command", async () => {
    const prepared = await prepareElevatedBackgroundCommand(
      'sudo ls "$CLAI_RUN_DIR"',
      { requestSecret: async () => "pw", env: { CLAI_RUN_DIR: "/runs/child-1" } },
      { isRoot: () => false, available: async () => true, runAuth: async () => ({ ok: true, output: "", exitCode: 0 }) },
    );
    expect(prepared?.prepared && prepared.spec.argv).toEqual(["-S", "-p", "", "env", "CLAI_RUN_DIR=/runs/child-1", SHELL, "-c", 'sudo ls "$CLAI_RUN_DIR"']);
  });

  it("rejects tty-only tools with terminal session guidance", async () => {
    const prepared = await prepareElevatedBackgroundCommand(
      "ssh user@host uptime",
      { requestSecret: async () => "pw" },
    );
    expect(prepared?.prepared).toBe(false);
    if (prepared && !prepared.prepared) {
      expect(prepared.result.output).toMatch(/terminal\.start/);
    }
  });
});

describe("tryRunElevatedWithoutTty", () => {
  const prev = getAllowInteractiveStdinInherit();
  afterEach(() => {
    setAllowInteractiveStdinInherit(prev);
  });

  it("returns undefined when no secret port", async () => {
    const r = await tryRunElevatedWithoutTty("sudo whoami", {});
    expect(r).toBeUndefined();
  });

  it("returns undefined for non-interactive commands", async () => {
    const r = await tryRunElevatedWithoutTty("ls -la", {
      requestSecret: async () => "x",
    });
    expect(r).toBeUndefined();
  });

  it("returns undefined when already root — no modal, no wrap", async () => {
    let prompted = false;
    const r = await tryRunElevatedWithoutTty(
      "sudo whoami",
      {
        requestSecret: async () => {
          prompted = true;
          return "x";
        },
      },
      { isRoot: () => true },
    );
    expect(r).toBeUndefined();
    expect(prompted).toBe(false);
  });

  it("returns cancelled when secret modal is dismissed", async () => {
    const r = await tryRunElevatedWithoutTty(
      "sudo whoami",
      { requestSecret: async () => undefined },
      { isRoot: () => false, available: async () => true },
    );
    expect(r?.ok).toBe(false);
    expect(r?.exitCode).toBe(130);
    expect(r?.output).toMatch(/cancelled/i);
  });

  it("fails clearly when sudo is unavailable", async () => {
    const r = await tryRunElevatedWithoutTty(
      "sudo whoami",
      { requestSecret: async () => "x" },
      { isRoot: () => false, available: async () => false },
    );
    expect(r?.ok).toBe(false);
    expect(r?.output).toMatch(/sudo is unavailable/i);
  });

  it("elevates compound sudo pipelines through a whole-command shell wrap", async () => {
    const runs: Parameters<typeof spawnArgv>[0][] = [];
    const r = await tryRunElevatedWithoutTty(
      "cd /tmp && sudo nmap -sS example.com | tee out.txt",
      { requestSecret: async () => "pw" },
      {
        isRoot: () => false,
        available: async () => true,
        run: async (args) => {
          runs.push(args);
          return { ok: true, output: "done", exitCode: 0 };
        },
      },
    );
    expect(r?.ok).toBe(true);
    expect(runs).toHaveLength(2);
    expect(runs[0]).toMatchObject({
      command: "sudo",
      argv: ["-S", "-p", "", "-v"],
      stdinText: "pw\n",
    });
    expect(runs[1]).toMatchObject({
      command: "sudo",
      argv: [
        "-S",
        "-p",
        "",
        SHELL,
        "-c",
        "cd /tmp && sudo nmap -sS example.com | tee out.txt",
      ],
      stdinText: "pw\n",
    });
  });

  it("runs the elevated command in the resolved shell with the run environment", async () => {
    const runs: Parameters<typeof spawnArgv>[0][] = [];
    const env = { CLAI_RUN_DIR: "/runs/child-1", GIT_OPTIONAL_LOCKS: "0" };
    const r = await tryRunElevatedWithoutTty(
      'sudo ls "$CLAI_RUN_DIR"',
      { requestSecret: async () => "pw", env },
      {
        isRoot: () => false,
        available: async () => true,
        run: async (args) => {
          runs.push(args);
          return { ok: true, output: "", exitCode: 0 };
        },
      },
    );
    expect(r?.ok).toBe(true);
    expect(runs[1]?.argv).toEqual(["-S", "-p", "", "env", "CLAI_RUN_DIR=/runs/child-1", "GIT_OPTIONAL_LOCKS=0", SHELL, "-c", 'sudo ls "$CLAI_RUN_DIR"']);
  });

  it("elevates sudo with uppercase flags without mangling them", async () => {
    const runs: Parameters<typeof spawnArgv>[0][] = [];
    const r = await tryRunElevatedWithoutTty(
      "sudo -E -u root env",
      { requestSecret: async () => "pw" },
      {
        isRoot: () => false,
        available: async () => true,
        run: async (args) => {
          runs.push(args);
          return { ok: true, output: "", exitCode: 0 };
        },
      },
    );
    expect(r?.ok).toBe(true);
    expect(runs[1]?.argv).toEqual([
      "-S",
      "-p",
      "",
      SHELL,
      "-c",
      "sudo -E -u root env",
    ]);
  });

  it("surfaces authentication failure without running the command", async () => {
    const runs: Parameters<typeof spawnArgv>[0][] = [];
    const r = await tryRunElevatedWithoutTty(
      "sudo whoami",
      { requestSecret: async () => "wrong" },
      {
        isRoot: () => false,
        available: async () => true,
        run: async (args) => {
          runs.push(args);
          return { ok: false, output: "Sorry, try again.", exitCode: 1 };
        },
      },
    );
    expect(r?.ok).toBe(false);
    expect(r?.output).toMatch(/authentication failed/i);
    expect(runs).toHaveLength(1);
  });

  it("routes tty-only tools to interactive sessions instead of sudo", async () => {
    const r = await tryRunElevatedWithoutTty("ssh user@host uptime", {
      requestSecret: async () => "x",
    });
    expect(r?.ok).toBe(false);
    expect(r?.output).toMatch(/terminal\.start/);
    expect(r?.output).not.toMatch(/simple `sudo/);
  });
});

describe("interactive stdin inherit policy", () => {
  const prev = getAllowInteractiveStdinInherit();
  afterEach(() => {
    setAllowInteractiveStdinInherit(prev);
  });

  it("defaults true and can be disabled for TUI", () => {
    setAllowInteractiveStdinInherit(true);
    expect(getAllowInteractiveStdinInherit()).toBe(true);
    setAllowInteractiveStdinInherit(false);
    expect(getAllowInteractiveStdinInherit()).toBe(false);
  });
});

describe("bare sudo stdin interception", () => {
  it("prepares background sudo -S through the managed secret path", async () => {
    let prompted = 0;
    const prepared = await prepareElevatedBackgroundCommand(
      "sudo -S whoami",
      {
        requestSecret: async () => {
          prompted += 1;
          return "pw";
        },
      },
      {
        isRoot: () => false,
        available: async () => true,
        runAuth: async () => ({ ok: true, output: "", exitCode: 0 }),
      },
    );

    expect(prompted).toBe(1);
    expect(prepared?.prepared).toBe(true);
    if (prepared?.prepared) {
      expect(prepared.spec).toMatchObject({
        command: "sudo",
        argv: ["-S", "-p", "", SHELL, "-c", "sudo -S whoami"],
        stdinText: "pw\n",
      });
    }
  });

  it("runs foreground sudo -S only after managed password capture", async () => {
    const runs: Parameters<typeof spawnArgv>[0][] = [];
    let prompted = 0;
    const result = await tryRunElevatedWithoutTty(
      "sudo -S whoami",
      {
        requestSecret: async () => {
          prompted += 1;
          return "pw";
        },
      },
      {
        isRoot: () => false,
        available: async () => true,
        run: async (args) => {
          runs.push(args);
          return { ok: true, output: "ok", exitCode: 0 };
        },
      },
    );

    expect(result?.ok).toBe(true);
    expect(prompted).toBe(1);
    expect(runs).toHaveLength(2);
    expect(runs[0]).toMatchObject({
      command: "sudo",
      argv: ["-S", "-p", "", "-v"],
      stdinText: "pw\n",
    });
    expect(runs[1]).toMatchObject({
      command: "sudo",
      argv: ["-S", "-p", "", SHELL, "-c", "sudo -S whoami"],
      stdinText: "pw\n",
      interactiveStdin: false,
    });
  });

  const boundaryCommands = [
    "echo ready & sudo -S whoami",
    "(sudo -S whoami)",
    "env sudo -S whoami",
  ];

  it.each(boundaryCommands)(
    "prepares background managed capture for %s",
    async (command) => {
      let prompted = 0;
      const prepared = await prepareElevatedBackgroundCommand(
        command,
        {
          requestSecret: async () => {
            prompted += 1;
            return "pw";
          },
        },
        {
          isRoot: () => false,
          available: async () => true,
          runAuth: async () => ({ ok: true, output: "", exitCode: 0 }),
        },
      );

      expect(prompted).toBe(1);
      expect(prepared?.prepared).toBe(true);
      if (prepared?.prepared) {
        expect(prepared.spec).toMatchObject({
          command: "sudo",
          argv: ["-S", "-p", "", SHELL, "-c", command],
          stdinText: "pw\n",
        });
      }
    },
  );

  it.each(boundaryCommands)(
    "captures the password before running %s in the foreground",
    async (command) => {
      const runs: Parameters<typeof spawnArgv>[0][] = [];
      let prompted = 0;
      const result = await tryRunElevatedWithoutTty(
        command,
        {
          requestSecret: async () => {
            prompted += 1;
            return "pw";
          },
        },
        {
          isRoot: () => false,
          available: async () => true,
          run: async (args) => {
            runs.push(args);
            return { ok: true, output: "ok", exitCode: 0 };
          },
        },
      );

      expect(result?.ok).toBe(true);
      expect(prompted).toBe(1);
      expect(runs).toHaveLength(2);
      expect(runs[1]).toMatchObject({
        command: "sudo",
        argv: ["-S", "-p", "", SHELL, "-c", command],
        stdinText: "pw\n",
        interactiveStdin: false,
      });
    },
  );
});
