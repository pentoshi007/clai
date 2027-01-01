
import { spawnSync } from "node:child_process";
import { accessSync, chmodSync, constants, existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname, join } from "node:path";

import { homedir } from "node:os";
import { updateOriginEnvironment } from "./update-origin.js";

export function isBunRuntime(): boolean {
  return typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
}

export function bundledBunPackage(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string | undefined {
  const supportedPlatform = platform === "darwin" || platform === "linux";
  const supportedArch = arch === "arm64" || arch === "x64";
  if (!supportedPlatform || !supportedArch) return undefined;
  return `@oven/bun-${platform}-${arch === "arm64" ? "aarch64" : "x64-baseline"}`;
}

function bundledBunExecutable(): string | undefined {
  const name = bundledBunPackage();
  if (!name) return undefined;
  try {
    return join(dirname(createRequire(import.meta.url).resolve(`${name}/package.json`)), "bin", "bun");
  } catch {
    return undefined;
  }
}

export function findBunExecutable(): string | undefined {
  const binName = process.platform === "win32" ? "bun.exe" : "bun";
  const fromEnv = process.env.BUN_INSTALL
    ? join(process.env.BUN_INSTALL, "bin", binName)
    : undefined;
  const claiBin = join(homedir(), ".clai", "bin", binName);
  const bunHomeBin = join(homedir(), ".bun", "bin", binName);

  const localAppData = process.env.LOCALAPPDATA
    ? join(process.env.LOCALAPPDATA, "bun", binName)
    : undefined;
  const appData = process.env.APPDATA
    ? join(process.env.APPDATA, "bun", "bin", binName)
    : undefined;

  const candidates = [
    bundledBunExecutable(),
    fromEnv,
    claiBin,
    bunHomeBin,
    localAppData,
    appData,
    ...(process.env.PATH ?? "")
      .split(delimiter)
      .filter(Boolean)
      .map((dir) => join(dir, binName)),
  ].filter((p): p is string => Boolean(p));

  const checkMode = process.platform === "win32" ? constants.F_OK : constants.X_OK;

  for (const path of candidates) {
    try {
      accessSync(path, checkMode);
      return path;
    } catch {
    }
  }
  return undefined;
}

function verifyBun(bunPath: string): string | undefined {
  try {
    const result = spawnSync(bunPath, ["--version"], {
      encoding: "utf8",
      timeout: 15000,
      windowsHide: true,
    });
    if (result.status === 0 && result.stdout) {
      return result.stdout.trim();
    }
  } catch {
  }
  return undefined;
}

export function autoInstallBun(): string | undefined {
  if (process.env.CLAI_NO_BUN_AUTO_INSTALL === "1") return undefined;
  const targetDir = join(homedir(), ".clai");
  const binName = process.platform === "win32" ? "bun.exe" : "bun";
  const targetBin = join(targetDir, "bin", binName);

  mkdirSync(join(targetDir, "bin"), { recursive: true });

  const env = {
    ...process.env,
    BUN_INSTALL: targetDir,
  };

  console.log("  [clai] Installing Bun runtime for full-screen UI...");
  let installed = false;

  try {
    if (process.platform === "win32") {
      const psResult = spawnSync(
        "powershell",
        [
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-Command",
          "[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; irm https://bun.sh/install.ps1 | iex",
        ],
        { env, stdio: "inherit", windowsHide: true, timeout: 120000 },
      );

      if (psResult.status !== 0 && psResult.status !== null) {
        console.log("  [clai] PowerShell install failed, trying npm...");
        const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
        spawnSync(npmCmd, ["install", "-g", "bun"], {
          stdio: "inherit",
          timeout: 120000,
          windowsHide: true,
        });
      }
    } else {
      const res = spawnSync(
        "sh",
        ["-c", "curl -fsSL https://bun.sh/install | bash"],
        { env, stdio: "inherit", timeout: 120000 },
      );

      if (res.status !== 0) {
        spawnSync(
          "sh",
          ["-c", "wget -qO- https://bun.sh/install | bash"],
          { env, stdio: "inherit", timeout: 120000 },
        );
      }
    }

    const bunPath = existsSync(targetBin) ? targetBin : findBunExecutable();
    if (bunPath) {
      if (process.platform !== "win32" && bunPath === targetBin) {
        try {
          chmodSync(targetBin, 0o755);
        } catch {
        }
      }
      const version = verifyBun(bunPath);
      if (version) {
        console.log(`  [clai] ✓ Bun ${version} installed successfully`);
        installed = true;
        return bunPath;
      }
      console.log("  [clai] ⚠ Bun binary found but could not verify. Trying anyway...");
      installed = true;
      return bunPath;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.log(`  [clai] ⚠ Bun auto-install error: ${msg}`);
  }

  if (!installed) {
    console.log("  [clai] ⚠ Bun auto-install could not complete. Using classic REPL instead.");
    console.log("  [clai]   Manual install: https://bun.sh");
  }

  return findBunExecutable();
}

export function openTuiRuntimeHint(): string {
  return [
    "OpenTUI needs the Bun runtime to render the full-screen UI.",
    "clai will try to install Bun automatically on the next launch.",
    "  • Manual install: https://bun.sh",
    "  • Skip the TUI:  clai --classic  (uses the line-based REPL instead)",
  ].join("\n");
}

export function reexecWithBunIfNeeded(entryPath: string): boolean {
  if (isBunRuntime()) return false;
  if (process.env.CLAI_NO_BUN_REEXEC === "1") return false;
  if (process.env.CLAI_FORCE_NODE === "1") return false;

  let bun = findBunExecutable();
  if (!bun) {
    bun = autoInstallBun();
  }
  if (!bun) return false;
  if (!entryPath) return false;

  const userArgs = process.argv.slice(2).filter((a) => {
    if (a === entryPath) return false;
    if (a.endsWith("src/index.ts") || a.endsWith("dist/index.js")) return false;
    return true;
  });

  const result = spawnSync(bun, [entryPath, ...userArgs], {
    stdio: "inherit",
    env: {
      ...updateOriginEnvironment(),
      CLAI_NO_BUN_REEXEC: "1",
      CLAI_BUN_REEXEC: "1",
    },
    windowsHide: true,
  });

  if (result.error) return false;
  process.exit(result.status ?? 1);
  return true;
}

export function isOpenTuiFfiError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /OpenTUI native FFI|native FFI is not available|Bun-only|@opentui\/core|Failed to initialize OpenTUI/i.test(
    msg,
  );
}

export function openTuiFailureReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const firstLine = (message.split("\n", 1)[0] ?? "").replace(/^Failed to initialize OpenTUI render library:\s*/, "").trim();
  return firstLine.length > 160 ? `${firstLine.slice(0, 159)}…` : firstLine;
}
