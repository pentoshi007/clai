import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const host = [
  "test/privilege-boundary.test.ts",
  "test/process-tree.test.ts",
  "test/os/process-group-zombies.test.ts",
  "test/jobs-stop.test.ts",
  "test/session-workspace-cleanup.test.ts",
  "test/os/runtime-error.test.ts",
  "test/dev-launcher-failure.test.ts",
  "test/install-download.test.ts",
  "test/update-install.test.ts",
  "test/update-detection-regressions.test.ts",
  "test/update-provenance.test.ts",
  "test/update-execution.test.ts",
  "test/update-metadata.test.ts",
  "test/update-permissions.test.ts",
  "test/update-windows-stage.test.ts",
  "test/update-windows-worker.test.ts",
  "test/store/session-prompts.test.ts",
  "test/app/session-prompts.test.ts",
  "test/ui-core/composer/saved-prompt-history.test.ts",
  "test/session-runtime/terminal-options.test.ts",
  "test/session-runtime/view-manager.test.ts",
  "test/ui-core/capabilities.test.ts",
  "test/ui-core/minimise-command.test.ts",
  "test/os/windows-console.test.ts",
  "test/os/windows-architecture.test.ts",
  "test/session-runtime/startup.test.ts",
  "test/session-runtime/startup-identity.test.ts",
  "test/session-runtime/startup.integration.test.ts",
  "test/session-runtime/metadata-write.test.ts",
  "test/session-runtime/store.test.ts",
  "test/session-runtime/cli-pipe.integration.test.ts",
  "test/session-runtime/launch.test.ts",
  "test/os/process-identity.test.ts",
  "test/interactive-session/pipe-process.test.ts",
  "test/rtk-install.test.ts",
  "test/rtk-maintenance-windows.test.ts",
  "test/rtk-windows-binary-fallback.test.ts",
  "test/rtk-windows-portable.test.ts",
  "test/rtk-archive.test.ts",
  "test/rtk-binary-selection.test.ts",
  "test/rtk-command.test.ts",
  "test/mcp",
];

const canonical = [
  "test/store/audit-rotation.test.ts",
  "test/store/session-stability.test.ts",
  "test/llm/generation-tools.test.ts",
  "test/llm/generation-phases.test.ts",
  "test/app/session-generation.test.ts",
  "test/app/live-generation.test.ts",
  "test/tool-output-saving.test.ts",
  "test/shell-handoff.test.ts",
  "test/agent/live-shell-responder.test.ts",
  "test/agent/subq-text-tools.test.ts",
  "test/ui-core/rendering/named-tool-markup.test.ts",
  "test/agent/call-scheduling.test.ts",
  "test/agent/verification-scheduling.test.ts",
  "test/agent/parallel-calls.test.ts",
  "test/classic/blocks/tool-status-ball.test.ts",
  "test/release-targets.test.ts",
  "test/ui-core/ui-selection.test.ts",
  "test/ui-core/rendering/reasoning-markdown.test.ts",
  "test/ui-core/effort-picker.test.ts",
  "test/ui-core/orchestration-modes.test.ts",
  "test/ui-core/bootstrap/overlay-ports.test.ts",
  "test/app/session-subagent-auth.test.ts",
  "test/app/session-subagent-lifecycle.test.ts",
  "test/agent/tool-authorization.test.ts",
  "test/agent/turn-end.test.ts",
  "test/agent/model-only-rounds.test.ts",
  "test/agent/orchestration-index.test.ts",
  "test/safety/shell-execution-evidence.test.ts",
  "test/store/history-session-thinking.test.ts",
  "test/ui-core/session-model-picker.test.ts",
  "test/app/session-context-limit-trigger.test.ts",
  "test/llm/zen-context-limits.test.ts",
  "test/llm/free-model-limits.test.ts",
  "test/llm/zen-profile.test.ts",
  "test/llm/zen-tools.test.ts",
  "test/llm/free-savant-responses.test.ts",
  "test/ui-core/question-flow.test.ts",
  "test/agent/user-ask.test.ts",
  "test/credentials.test.ts",
  "test/conformance/composer-steering.test.ts",
  "test/ui-core/composer/submission-timing.test.ts",
  "test/store/findings.test.ts",
  "test/ui-core/rendering/findings-view.test.ts",
  "test/agent/findings-isolation.test.ts",
  "test/agent/steer-request-boundary.test.ts",
  "test/rea",
  "test/agent/stable-catalog-cache-continuity.test.ts",
];

const openTui = [
  "test/tui-v2/settings.test.ts",
  "test/tui-v2/context-limit-chip.test.ts",
  "test/tui-v2/thinking-markdown.test.ts",
  "test/tui-v2/question-modal.test.ts",
  "test/tui-v2/agent-tabs.test.ts",
  "test/tui-v2/expanded-overlays.test.ts",
  "test/tui-v2/app/tool-parity.test.ts",
  "test/tui-v2/follow-up-mode.test.ts",
  "test/tui-v2/compacted-card-native.test.ts",
  "test/tui-v2/pager-code-copy.test.ts",
  "test/tui-v2/session-panes.test.ts",
];

const macHost = [
  "test/jobs-durable.test.ts",
  "test/jobs-resource-hygiene.test.ts",
  "test/classic",
  "test/ui-core",
  "test/noninteractive",
];

const windowsClassic = [
  "test/classic/no-opentui.test.ts",
  "test/classic/architecture.test.ts",
  "test/classic/app/footer-layout.test.ts",
  "test/classic/app/agent-tabs.test.ts",
  "test/classic/expanded-overlays.test.ts",
  "test/classic/app/settings.test.ts",
  "test/classic/composer/chip-colors.test.ts",
  "test/classic/panels/picker.test.ts",
  "test/classic/chrome/status-density.test.ts",
  "test/classic/app/context-limit-chip.test.ts",
  "test/classic/app/context-limit-shortcut.test.ts",
  "test/classic/blocks/thinking-lines.test.ts",
  "test/classic/panels/question.test.ts",
  "test/classic/app/follow-up-mode.test.ts",
  "test/classic/shell-handoff.test.ts",
  "test/classic/blocks/job-call-cards.test.ts",
  "test/classic/blocks/subagent-call-cards.test.ts",
  "test/classic/blocks/compacted-cards.test.ts",
  "test/classic/app/pager-code-copy.test.ts",
  "test/classic/app/findings.test.ts",
];

const presentation = [
  "test/tui-v2/presentation-native.test.ts",
  "--testNamePattern=composer-chip-colors|tool-output-preview|tool-status-ball|status-navigation|footer-layout|shell-handoff|job-call-cards",
];

export function platformSuites(platform) {
  if (platform === "darwin") {
    return { host: [["--host", ...host, ...macHost]], canonical: [[...canonical, ...openTui], presentation] };
  }
  return {
    host: [["--host", ...host, "test/classic/app/prompts.test.ts"]],
    canonical: [[...canonical, ...windowsClassic]],
  };
}

function runTests(groups) {
  const workers = process.platform === "darwin" ? ["--maxWorkers=4"] : [];
  for (const args of groups) {
    execFileSync(process.execPath, ["scripts/run-tests.mjs", ...args, "--reporter=dot", ...workers], {
      cwd: root, stdio: ["inherit", 2, 2],
    });
  }
}

function compileLeftovers(dir) {
  return readdirSync(dir).filter((name) => name.endsWith(".bun-build"));
}

function buildWithoutLeftovers(target, outdir, options) {
  const existing = new Set(compileLeftovers(root));
  execFileSync("bun", ["run", "scripts/build.ts", "--target", target, "--outdir", outdir], options);
  const left = [...compileLeftovers(root).filter((name) => !existing.has(name)), ...compileLeftovers(outdir)];
  if (left.length > 0) throw new Error(`scripts/build.ts left Bun compile copies behind: ${left.join(", ")}`);
}

function macSmoke() {
  const work = mkdtempSync(join(tmpdir(), "clai-macos-"));
  const env = {
    ...process.env,
    CLAI_CONFIG_DIR: join(work, "config"),
    CLAI_DATA_DIR: join(work, "data"),
    CLAI_ARTIFACT_DIR: join(work, "artifacts"),
    CLAI_LOG_DIR: join(work, "logs"),
    CLAI_NO_UPDATE_CHECK: "1",
    CLAI_DISABLE_KEYCHAIN: "1",
  };
  const options = { cwd: root, env, stdio: ["inherit", 2, 2] };
  const target = `bun-darwin-${process.arch}`;
  const binary = join(work, `clai-${target}`);
  try {
    execFileSync("npm", ["run", "build"], options);
    execFileSync(process.execPath, ["dist/index.js", "--version"], options);
    execFileSync(process.execPath, ["scripts/mcp-builtins-smoke.mjs"], options);
    execFileSync("python3", ["scripts/pty-smoke.py", "--timeout", "20"], options);
    buildWithoutLeftovers(target, work, options);
    execFileSync(binary, ["--version"], options);
    execFileSync(binary, ["--help"], { ...options, stdio: ["ignore", "ignore", 2] });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export function isLocalMac(platform, env) {
  return platform === "darwin" && env.GITHUB_ACTIONS !== "true";
}

export function runMacChecks(completed) {
  if (!isLocalMac(process.platform, process.env)) throw new Error("Run macOS checks on a local Mac only.");
  console.error("clai: running local macOS checks");
  const suites = platformSuites("darwin");
  if (completed !== "host") runTests(suites.host);
  if (completed !== "canonical") runTests(suites.canonical);
  macSmoke();
  console.error("clai: local macOS checks passed");
}

function main(command) {
  if (command === "macos") return runMacChecks();
  if (command === "windows-host") return runTests(platformSuites("win32").host);
  if (command === "windows-canonical") return runTests(platformSuites("win32").canonical);
  throw new Error(`Unknown platform check: ${command}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv[2]);
