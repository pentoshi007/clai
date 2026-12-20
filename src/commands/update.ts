import chalk from "chalk";
import { getConfig, updateConfig } from "../store/config.js";
import { getCurrentVersion } from "./current-version.js";
import {
  detectInstallMethod,
  performUpdate,
  resolveInstallEnv,
  type InstallMethod,
  type SecretRequester,
  type UpdateProgress,
  type UpdateInstallResult,
} from "./update-install.js";

import { fetchLatestRelease } from "./update/metadata.js";
import { compareVersions } from "./update/verification.js";

export { getCurrentVersion };

const CURRENT_VERSION = getCurrentVersion();

export const UPDATE_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
const CHECK_INTERVAL_MS = UPDATE_CHECK_INTERVAL_MS;

function isNewer(remote: string, local: string): boolean {
  return compareVersions(remote, local) > 0;
}

export async function fetchLatestVersion(signal?: AbortSignal): Promise<string | undefined> {
  const release = await fetchLatestRelease(signal);
  const tag = release?.tag_name?.replace(/^v/, "").trim();
  return tag ? tag : undefined;
}

export function updateCheckDisabledReason(): string | undefined {
  if (process.env.CLAI_OFFLINE === "1") return "offline mode";
  if (process.env.CLAI_NO_UPDATE_CHECK === "1") return "update checks disabled";
  return getConfig().offline ? "offline mode" : undefined;
}

function isUpdateCheckDisabled(): boolean {
  if (
    process.env.CLAI_OFFLINE === "1" ||
    process.env.CLAI_NO_UPDATE_CHECK === "1"
  )
    return true;
  return Boolean(getConfig().offline);
}

export function checkForUpdateSilent(): void {
  if (isUpdateCheckDisabled()) return;
  const config = getConfig();
  if (
    config.lastUpdateCheck &&
    Date.now() - config.lastUpdateCheck < CHECK_INTERVAL_MS
  )
    return;

  fetchLatestRelease()
    .then((release) => {
      if (!release) return;
      updateConfig({ lastUpdateCheck: Date.now() });
      if (isNewer(release.tag_name, CURRENT_VERSION)) {
        const ver = release.tag_name.replace(/^v/, "");
        console.log(
          chalk.yellow(`\n  ⬆ Update available: ${CURRENT_VERSION} → ${ver}`) +
            chalk.dim("  Run: /update or clai update\n"),
        );
      }
    })
    .catch(() => {});
}

export async function detectInstallMethodOrDev(signal?: AbortSignal): Promise<InstallMethod> {
  try {
    return detectInstallMethod(await resolveInstallEnv(signal));
  } catch {
    return { type: "unknown", detail: "detection failed" };
  }
}

export async function installUpdate(
  version: string,
  log?: (line: string) => void,
  stdio: "inherit" | "pipe" = "inherit",
  onProgress?: (progress: UpdateProgress) => void,
  signal?: AbortSignal,
  requestSecret?: SecretRequester,
): Promise<UpdateInstallResult> {
  const method = await detectInstallMethodOrDev(signal);
  const result = await performUpdate({
    version,
    method,
    stdio,
    ...(log ? { log } : {}),
    ...(onProgress ? { onProgress } : {}),
    ...(signal ? { signal } : {}),
    ...(requestSecret ? { requestSecret } : {}),
  });
  return result;
}

function reportInstallation(result: UpdateInstallResult, version: string, manualUrl: string): void {
  if (!result.ok) {
    process.exitCode = 1;
    console.log(chalk.yellow(`  ${result.message}`));
    console.log(chalk.dim(`  Manual: ${manualUrl}`));
    return;
  }
  if (result.outcome === "staged") {
    console.log(chalk.yellow(`  Update staged: ${result.message}`));
  } else {
    console.log(chalk.green(`  ✓ Updated to ${result.installedVersion ?? version} (${result.message})`));
    updateConfig({ lastUpdateCheck: Date.now() });
  }
  if (result.needsRestart) console.log(chalk.dim("  Close this installation and reopen clai to use the update."));
}

export async function runUpdate(): Promise<void> {
  console.log(chalk.dim("  Checking for updates..."));
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);
  try {
    const release = await fetchLatestRelease(controller.signal);
    if (!release) {
      process.exitCode = 1;
      console.log(chalk.red("  ✗ Could not retrieve valid update metadata from GitHub or the mirror. Check your connection and retry."));
      return;
    }
    const remoteVer = release.tag_name.replace(/^v/, "");
    if (!isNewer(release.tag_name, CURRENT_VERSION)) {
      console.log(chalk.green(`  ✓ Already on latest version (${CURRENT_VERSION})`));
      updateConfig({ lastUpdateCheck: Date.now() });
      return;
    }
    console.log(chalk.yellow(`  ⬆ New version available: ${CURRENT_VERSION} → ${remoteVer}`));
    if (release.published_at) console.log(chalk.dim(`  Released: ${release.published_at}`));
    const result = await installUpdate(remoteVer, (line) => console.log(line), "inherit", undefined, controller.signal);
    reportInstallation(result, remoteVer, release.html_url);
  } catch (error) {
    process.exitCode = 1;
    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith("update cancelled")) console.log(chalk.yellow(`  ${message}`));
    else console.log(chalk.red(`  ✗ Update failed: ${message}`));
  } finally {
    process.removeListener("SIGINT", abort);
    process.removeListener("SIGTERM", abort);
  }
}