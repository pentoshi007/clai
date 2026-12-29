import { execFile, spawn } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";

export type TreeSignalOutcome = "sent" | "gone" | "failed";

export function supportsProcessGroups(): boolean {
  return process.platform !== "win32";
}

export function processAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function processGroupAlive(processGroupId: number | undefined): boolean {
  if (!processGroupId || process.platform === "win32") return false;
  try {
    process.kill(-processGroupId, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function linuxGroupMemberState(pid: string, group: number): Promise<string | undefined> {
  const stat = await readFile(`/proc/${pid}/stat`, "utf8");
  const end = stat.lastIndexOf(")");
  const [state, , pgid] = stat.slice(end + 2).split(" ", 3);
  if (end < 0 || !state || !pgid) throw new Error("Invalid process status");
  return Number(pgid) === group ? state : undefined;
}

async function scanLinuxGroupZombies(group: number): Promise<string[] | undefined> {
  const pids = (await readdir("/proc")).filter(entry => /^\d+$/.test(entry));
  const zombies: string[] = [];
  for (const pid of pids) {
    const state = await linuxGroupMemberState(pid, group);
    if (!state) continue;
    if (state !== "Z") return undefined;
    zombies.push(pid);
  }
  return zombies.length ? zombies.sort() : undefined;
}

export async function groupHasOnlyZombies(group: number | undefined): Promise<boolean> {
  if (!group || process.platform !== "linux") return false;
  try {
    const first = await scanLinuxGroupZombies(group);
    if (!first) return false;
    const second = await scanLinuxGroupZombies(group);
    if (!second || second.length !== first.length) return false;
    return first.every((pid, index) => pid === second[index]);
  } catch {
    return false;
  }
}

function windowsTaskkill(pid: number, force: boolean): TreeSignalOutcome {
  try {
    const args = ["/PID", String(pid), "/T"];
    if (force) args.push("/F");
    const child = spawn("taskkill", args, {
      stdio: "ignore",
      windowsHide: true,
      detached: false,
    });
    child.on("error", () => undefined);
    child.unref();
    return "sent";
  } catch {
    return processAlive(pid) ? "failed" : "gone";
  }
}

export function terminateProcessTree(
  pid: number,
  options: { signal: NodeJS.Signals; processGroupId?: number | undefined },
): TreeSignalOutcome {
  if (!processAlive(pid) && !options.processGroupId) return "gone";
  if (process.platform === "win32") {
    return windowsTaskkill(pid, options.signal === "SIGKILL");
  }
  try {
    if (options.processGroupId) process.kill(-options.processGroupId, options.signal);
    else process.kill(pid, options.signal);
    return "sent";
  } catch {
    return processAlive(pid) ? "failed" : "gone";
  }
}

export async function hasLiveDescendants(pid: number): Promise<boolean> {
  if (process.platform === "win32") {
    return await new Promise((resolve) => {
      execFile(
        "wmic",
        ["process", "where", `ParentProcessId=${pid}`, "get", "ProcessId"],
        { windowsHide: true, timeout: 4_000 },
        (error, stdout) => {
          if (error) return resolve(false);
          resolve(/\d/.test(stdout.replace(/ProcessId/g, "")));
        },
      );
    });
  }
  return await new Promise((resolve) => {
    execFile(
      "ps",
      ["-o", "pid=", "--ppid", String(pid)],
      { timeout: 4_000 },
      (error, stdout) => {
        if (error) return resolve(false);
        resolve(stdout.trim().length > 0);
      },
    );
  });
}
