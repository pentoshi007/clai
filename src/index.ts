import "./os/user-environment.js";
import { Command, Option } from "commander";
import chalk from "chalk";
import { fileURLToPath } from "node:url";
import type { Mode, ProviderId } from "./types.js";
import { IDENTITIES, normalizeIdentity, type Identity } from "./identity.js";

const CLAI_ENTRY = fileURLToPath(import.meta.url);
import { readStdinText } from "./noninteractive/read-stdin.js";
import { getCurrentVersion } from "./commands/current-version.js";
import { registerScopeCommands } from "./commands/scope.js";
import {
  getConfig,
  getConfigPath,
  getProviderModel,
  setProviderModel,
  updateConfig,
} from "./store/config.js";
import { assertProvider, normalizeProvider } from "./llm/provider.js";
import { parsePermissionMode, permissionModeLabel } from "./safety/permission-mode.js";
import { canUseTui } from "./ui-core/bootstrap/can-use-tui.js";
import { loadProductionReact } from "./ui-core/bootstrap/production-react.js";
import {
  isBunRuntime,
  isOpenTuiFfiError,
  openTuiFailureReason,
  openTuiRuntimeHint,
  reexecWithBunIfNeeded,
} from "./os/bun-runtime.js";
import {
  UI_FLAG_CHOICES,
  resolveUiChoice,
  type UiChoice,
} from "./ui-core/bootstrap/ui-selection.js";
import { resolveResumeOption, type ResumeTarget } from "./ui-core/bootstrap/resume-option.js";
import { warnOnce } from "./ui/warn-once.js";
import { tryRunDurableInteractive } from "./session-runtime/client.js";
import type { IndependentRuntimeOptions } from "./session-runtime/start-runtime.js";
import { RUNTIME_HOST_ENV, adoptRuntimeChildEnvironment, isIndependentRuntimeChild, runtimeChildSessionId } from "./session-runtime/launch.js";
import { listLiveSessionRuntimes } from "./session-runtime/discovery.js";
import { formatRuntimeError } from "./os/runtime-error.js";
import { restoreChildEnvironment } from "./os/windows-architecture.js";

interface GlobalOptions {
  mode?: Mode | undefined;
  identity?: string | undefined;
  provider?: string | undefined;
  model?: string | undefined;
  yes?: boolean | undefined;
  history?: boolean | undefined;
  showThinking?: boolean | undefined;
  verbose?: boolean | undefined;
  quiet?: boolean | undefined;
  tui?: boolean | undefined;
  classic?: boolean | undefined;
  ui?: string | undefined;
  resume?: string | boolean | undefined;
  continue?: boolean | undefined;
}

function modeOption(): Option {
  return new Option("--mode <mode>", "execution mode").choices([
    "ask",
    "agent",
    "plan",
  ]);
}

function resolveProvider(value?: string): ProviderId | undefined {
  return value ? assertProvider(value) : undefined;
}

function interactiveChildArgs(options: GlobalOptions): string[] {
  const args: string[] = [];
  if (options.mode) args.push("--mode", options.mode);
  const identity = options.identity ? normalizeIdentity(options.identity) : undefined;
  if (identity) args.push("--identity", identity);
  if (options.provider) args.push("--provider", options.provider);
  if (options.model) args.push("--model", options.model);
  if (process.platform === "win32") return [...args, "--classic"];
  if (options.tui) args.push("--tui");
  if (options.classic) args.push("--classic");
  if (options.ui) args.push("--ui", options.ui);
  return args;
}

function runtimeUi(options: GlobalOptions): "classic" | "tui" | "auto" {
  if (process.platform === "win32" || options.classic || options.ui === "classic") return "classic";
  return options.tui || options.ui === "tui" ? "tui" : "auto";
}

async function startInteractive(
  options: GlobalOptions,
  resolved: {
    mode: Mode;
    identity?: Identity | undefined;
    provider: ProviderId | undefined;
    model: string;
    modelExplicit?: boolean | undefined;
    noHistory: boolean | undefined;
    resume?: ResumeTarget | undefined;
  },
): Promise<void> {
  const durable = await tryRunDurableInteractive({
    entryPath: CLAI_ENTRY,
    childArgs: interactiveChildArgs(options),
    noHistory: resolved.noHistory,
    ui: runtimeUi(options),
    ...(resolved.resume ? { resume: resolved.resume } : {}),
  });
  if (durable) return;

  loadProductionReact();
  const childSessionId = runtimeChildSessionId();
  const interactiveOptions = {
    ...resolved,
    ...(childSessionId ? { sessionId: childSessionId } : {}),
  };
  if (isIndependentRuntimeChild()) {
    const { startIndependentRuntime } = await import("./session-runtime/start-runtime.js");
    return startIndependentRuntime(interactiveOptions);
  }
  const ui = resolveUiChoice(options);
  if (ui === "noninteractive") {
    throw new Error("No prompt supplied; pass a prompt or pipe one on stdin.");
  }
  return startForeground(ui, interactiveOptions);
}

function prepareTui(): boolean {
  const gate = canUseTui();
  if (!gate.ok) {
    warnOnce(`TUI unavailable (${gate.reason}); using classic.`);
    return false;
  }
  if (isBunRuntime()) return true;
  reexecWithBunIfNeeded(CLAI_ENTRY);
  warnOnce(openTuiRuntimeHint());
  return false;
}

async function startForeground(ui: UiChoice, options: IndependentRuntimeOptions): Promise<void> {
  if (process.platform !== "win32" && ui === "tui" && prepareTui()) {
    try {
      const { startTuiV2 } = await import("./tui-v2/bootstrap/start-tui-v2.js");
      return await startTuiV2(options);
    } catch (error) {
      if (!isOpenTuiFfiError(error)) throw error;
      warnOnce(`Failed to start OpenTUI renderer (${openTuiFailureReason(error)}); using classic.`);
    }
  }
  const { startClassic } = await import("./classic/bootstrap/start-classic.js");
  return startClassic(options);
}

async function oneShot(
  promptParts: string[] | undefined,
  options: GlobalOptions,
): Promise<void> {
  const promptFromArgs = promptParts?.join(" ").trim() ?? "";
  const identity = options.identity === undefined ? undefined : normalizeIdentity(options.identity);
  if (options.identity !== undefined && identity === undefined) {
    console.error(chalk.red(`Invalid identity "${options.identity}". Valid values: ${IDENTITIES.join(", ")}.`));
    process.exitCode = 1;
    return;
  }
  const config = getConfig();
  const provider = resolveProvider(options.provider);
  const activeProvider = provider ?? config.defaultProvider;
  const mode = options.mode ?? "agent";
  const model = options.model ?? getProviderModel(activeProvider);
  const prompt =
    promptFromArgs ||
    (!isIndependentRuntimeChild() && resolveUiChoice(options) === "noninteractive" && !process.stdin.isTTY
      ? await readStdinText(process.stdin)
      : "");

  const resume = resolveResumeOption(options);

  if (!prompt) {
    await startInteractive(options, {
      mode,
      ...(identity ? { identity } : {}),
      provider,
      model,
      modelExplicit: options.model !== undefined,
      noHistory: options.history === false,
      ...(resume ? { resume } : {}),
    });
    return;
  }

  if (resume) {
    warnOnce(
      "--resume/--continue apply to the interactive UI only; ignored for a one-shot prompt.",
    );
  }

  const { resolveTurnInput } = await import("./attachments/service.js");
  const resolved = await resolveTurnInput({
    prompt,
    mode,
    provider: activeProvider,
    model,
  });
  if (resolved.fallbackReason) {
    console.error(chalk.dim(`  ${resolved.fallbackReason}`));
  }
  for (const issue of resolved.imageIssues) {
    console.error(chalk.yellow(`  ${issue}`));
  }
  const { startNoninteractive } = await import("./noninteractive/start-noninteractive.js");
  const result = await startNoninteractive({
    prompt: resolved.prompt,
    historyPrompt: prompt,
    provider: resolved.provider,
    model: resolved.model,
    mode: resolved.mode,
    ...(identity ? { identity } : {}),
    yes: options.yes,
    noHistory: options.history === false,
    showThinking: options.showThinking,
    verbose: options.verbose,
    quiet: options.quiet,
    images: [...resolved.images],
    visionProven: resolved.capability.support === "yes",
  });
  process.exitCode = result.exitCode;
}

function printError(error: unknown): void {
  console.error(
    chalk.red(formatRuntimeError(error)),
  );
}

async function main(): Promise<void> {
  adoptRuntimeChildEnvironment();
  if (process.env[RUNTIME_HOST_ENV]) {
    const { runRuntimeHostFromEnvironment } = await import("./session-runtime/host.js");
    if (await runRuntimeHostFromEnvironment()) return;
  }
  if (process.platform === "win32" && runtimeChildSessionId()) restoreChildEnvironment(process.env);
  const program = new Command();
  registerGlobalOptions(program);
  registerConfigCommand(program);
  registerKeyCommands(program);
  registerProviderCommands(program);
  registerAuthCommand(program);
  registerBrowserCommands(program);
  registerHistoryCommand(program);
  registerMaintenanceCommands(program);
  registerScopeCommands(program);
  registerPrivacyCommands(program);
  await program.parseAsync(process.argv);
}

function registerGlobalOptions(program: Command): void {
  program
    .name("clai")
    .description(
      "A cross-platform AI CLI assistant with ask, agent, and plan modes. Built by Aniket Pandey, pentoshi007 on GitHub.",
    )
    .version(getCurrentVersion())
    .addOption(modeOption())
    .option("--identity <identity>", "agent identity: developer (default) or hacker")
    .option("--provider <provider>", "LLM provider to use")
    .option("--model <model>", "model to use")
    .option("-y, --yes", "auto-confirm tool execution for one-shot agent mode")
    .option(
      "--no-history",
      "do not persist this session to history (in-memory only)",
    )
    .option(
      "--show-thinking",
      "print reasoning to stderr (or set CLAI_SHOW_THINKING=1)",
    )
    .option("--verbose", "show expanded tool output and diff hunks")
    .option("--quiet", "write only the final answer to stdout")
    .addOption(process.platform === "win32"
      ? new Option("--tui").hideHelp()
      : new Option("--tui", "launch OpenTUI; ignored when a prompt is supplied"))
    .option("--classic", process.platform === "win32"
      ? "launch Classic, the only Windows UI; ignored when a prompt is supplied"
      : "launch classic UI; ignored when a prompt is supplied")
    .option(
      "--resume [sessionId]",
      "resume the latest session, or a session by id (accepts a unique id prefix); ignored when a prompt is supplied",
    )
    .option(
      "-c, --continue",
      "resume the most recent session for this directory, starting fresh when it has none; ignored when a prompt is supplied",
    )
    .addOption(
      new Option(
        "--ui <mode>",
        process.platform === "win32" ? "classic" : "interactive frontend: tui (OpenTUI) or classic. v2/opentui alias tui; legacy/ink alias classic; ignored when a prompt is supplied",
      ).choices([...UI_FLAG_CHOICES]).hideHelp(process.platform === "win32"),
    )
    .argument("[prompt...]", "one-shot prompt")
    .action(
      async (promptParts: string[] | undefined, options: GlobalOptions) => {
        await oneShot(promptParts, options);
      },
    );
}

function registerConfigCommand(program: Command): void {
  program
    .command("config")
    .description("print, set, or get configuration settings")
    .argument("[key]", "config key to get, or 'set' action")
    .argument("[value]", "config value to set, or key if first arg is 'set'")
    .argument("[value2]", "value if using 'config set key value'")
    .action((key?: string, value?: string, value2?: string) => {
      const current = getConfig();
      if (!key) {
        console.log(`Config path: ${getConfigPath()}`);
        console.log(JSON.stringify(current, null, 2));
        return;
      }
      const explicit = key === "set" || key === "get";
      const targetKey = explicit ? value : key;
      if (!targetKey) {
        console.error(chalk.red("  ✗ Missing configuration key"));
        process.exit(1);
      }
      if (!(targetKey in current)) {
        console.error(chalk.red(`  ✗ Unknown configuration key: ${targetKey}`));
        console.error(`  Available keys: ${Object.keys(current).join(", ")}`);
        process.exit(1);
      }
      const existing: unknown = Reflect.get(current, targetKey);
      if (key === "get" || (!explicit && value === undefined)) {
        console.log(existing);
        return;
      }
      setConfigValue(targetKey, explicit ? value2 : value, typeof existing);
    });
}

function setConfigValue(key: string, value: string | undefined, currentType: string): void {
  if (value === undefined) {
    console.error(chalk.red("  ✗ Missing value for key: " + key));
    process.exit(1);
  }
  if (key === "permissions") {
    const permissions = parsePermissionMode(value);
    if (!permissions) {
      console.error(chalk.red("  ✗ Permissions must be default, auto-allow, or full-access"));
      process.exitCode = 1;
      return;
    }
    updateConfig({ permissions });
    console.log(chalk.green(`  ✓ Set permissions = ${permissionModeLabel(permissions)}`));
    return;
  }
  let typedValue: string | boolean | number = value;
  if (currentType === "boolean") typedValue = ["true", "1", "yes"].includes(value);
  if (currentType === "number") {
    typedValue = Number(value);
    if (Number.isNaN(typedValue)) {
      console.error(chalk.red(`  ✗ Value for ${key} must be a number`));
      process.exit(1);
    }
  }
  updateConfig({ [key]: typedValue });
  console.log(chalk.green(`  ✓ Set ${key} = ${typedValue}`));
}

function registerKeyCommands(program: Command): void {
  program
    .command("set")
    .description("store or append an API key (multi-key) or endpoint URL")
    .argument("<provider>", "provider id")
    .argument("[apiKey]", "API key")
    .option("--from-env <envVar>", "import key from environment variable")
    .option("--stdin", "read key from stdin")
    .option(
      "--url <url>",
      "endpoint / base URL (Ollama, Modal, Lightning) — repeatable; last becomes active",
      (value: string, previous: string[] | undefined) => [
        ...(previous ?? []),
        value,
      ],
    )
    .option("--skip-ping", "save without pinging provider")
    .action(
      async (
        provider: string,
        apiKey: string | undefined,
        options: {
          fromEnv?: string | undefined;
          stdin?: boolean | undefined;
          url?: string | string[] | undefined;
          skipPing?: boolean | undefined;
        },
      ) => {
        const { setProviderKey } = await import("./commands/providers.js");
        await setProviderKey(provider, apiKey, options);
      },
    );

  program
    .command("unset")
    .description("remove all stored API keys for a provider")
    .argument("<provider>", "provider id")
    .option("--url", "remove the stored endpoint URLs instead of the keys")
    .action(async (provider: string, options: { url?: boolean | undefined }) => {
      const { unsetProviderKey } = await import("./commands/providers.js");
      await unsetProviderKey(provider, options);
    });

  program
    .command("keys")
    .description("list configured providers with masked keys")
    .action(async () => {
      const { printProviderKeys } = await import("./commands/providers.js");
      await printProviderKeys();
    });
}

function registerProviderCommands(program: Command): void {
  program
    .command("use")
    .description("set the active default provider")
    .argument("<provider>", "provider id")
    .action(async (provider: string) => {
      const { useProvider } = await import("./commands/providers.js");
      await useProvider(provider);
    });

  program
    .command("provider")
    .description("switch provider or open interactive provider picker")
    .argument("[provider]", "provider id")
    .action(async (provider?: string) => {
      const { providerSwitcher } = await import("./commands/providers.js");
      await providerSwitcher(provider);
    });

  program
    .command("search-provider")
    .description("set the active search provider for web.search")
    .argument("<provider>", "search provider id (brave, tavily, duckduckgo)")
    .action(async (provider: string) => {
      const { useSearchProvider } =
        await import("./commands/search-providers.js");
      await useSearchProvider(provider);
    });

  program
    .command("model")
    .description("set the active model for the current provider")
    .argument("<model>", "model name")
    .action((model: string) => {
      const config = getConfig();
      setProviderModel(config.defaultProvider, model);
      console.log(`model=${model}`);
    });

  program
    .command("doctor")
    .description("check dependencies and provider configuration")
    .action(async () => {
      const { runDoctor } = await import("./commands/doctor.js");
      await runDoctor();
    });
}

function registerBrowserCommands(program: Command): void {
  const browser = program.command("browser").description("use agent-browser with your running Chrome Default profile");
  browser.command("doctor").description("check local browser prerequisites without attaching")
    .action(async () => {
      const { browserDoctor } = await import("./browser/agent-browser.js");
      browserDoctor();
    });
  browser.command("attach").description("verify Default in a new pinned tab and print the session name")
    .option("--use-port", "use only the port in the same Chrome DevToolsActivePort file")
    .action(async (options: { usePort?: boolean }) => {
      const { attachChrome } = await import("./browser/agent-browser.js");
      attachChrome(options.usePort === true);
    });
  browser.command("totp <session> <hostname> <ref>").description("fill an authenticator field for an authorized HTTPS test account")
    .action(async (session: string, hostname: string, ref: string) => {
      const { fillAuthenticator } = await import("./browser/agent-browser.js");
      fillAuthenticator(session, hostname, ref);
    });
}

function registerAuthCommand(program: Command): void {
  program
    .command("auth")
    .description(
      "authenticate a provider via browser/device flow (Qoder, Freebuff, Cline, ChatGPT Subscription, Github Copilot, Kiro, Omnirush, Antigravity, Grok Subscription)",
    )
    .argument("<provider>", "provider id (qoder, freebuff, cline, chatgpt, copilot, kiro, omnirush, antigravity, supergrok)")
    .option("--import", "import an existing app sign-in (Qoder/Freebuff/Cline/ChatGPT Subscription/Github Copilot/Kiro/Omnirush/Antigravity/Grok CLI)")
    .option("--browser", "authenticate via browser")
    .option("--headless", "authenticate via headless/device flow")
    .option("--pat", "prompt securely for a Qoder personal access token")
    .action(
      async (
        provider: string,
        options: {
          import?: boolean | undefined;
          browser?: boolean | undefined;
          headless?: boolean | undefined;
          pat?: boolean | undefined;
        },
      ) => {
        const auth = await import("./commands/providers.js");
        const id = provider.trim().toLowerCase();
        if (/^agy$|antigravity/.test(id)) return auth.authAntigravity("antigravity", options);
        if (id.startsWith("chatgpt") || ["codex", "openai-codex", "codex-cli"].includes(id)) return auth.authCodex("codex", options);
        if (/^github$|copilot/.test(id)) return auth.authCopilot("copilot", options);
        if (["freebuff", "fb", "free-buff"].includes(id)) return auth.authFreebuff("freebuff", options);
        if (/^kr$|kiro/.test(id)) return auth.authKiro("kiro", options);
        if (["omni", "omni-rush"].includes(id) || id.includes("omnirush")) return auth.authOmnirush("omnirush", options);
        if (id.includes("qoder")) return auth.authQoder("qoder", options);
        if (normalizeProvider(id) === "supergrok") return auth.authSupergrok("supergrok", options);
        return auth.authCline(provider, options);
      },
    );
}

function registerHistoryCommand(program: Command): void {
  program
    .command("history")
    .description("list saved sessions")
    .option("--show <sessionId>", "print a saved session")
    .action(async (options: { show?: string | undefined }) => {
      const { getSession, listSessionSummaries } = await import("./store/history.js");
      const { resumeCommand } = await import("./ui-core/rendering/exit-summary.js");
      if (options.show) {
        const session = await getSession(options.show);
        if (!session) throw new Error(`No session found: ${options.show}`);
        process.stdout.write(`${JSON.stringify(session, null, 2)}\n`);
        return;
      }
      const [sessions, runtimes] = await Promise.all([
        listSessionSummaries(),
        listLiveSessionRuntimes().catch(() => []),
      ]);
      const runtimeById = new Map(
        runtimes.map((runtime) => [runtime.sessionId, runtime]),
      );
      const savedIds = new Set(sessions.map((session) => session.id));
      for (const runtime of runtimes.filter(
        (candidate) => !savedIds.has(candidate.sessionId),
      )) {
        const state = runtime.busy
          ? "agent running"
          : runtime.attached
            ? "live, attached"
            : "live, detached";
        console.log(
          `${runtime.updatedAt} ${runtime.title ?? runtime.sessionId} (${state}) ${runtime.cwd}`,
        );
        console.log(`  ${resumeCommand(runtime.sessionId)}`);
      }
      for (const session of sessions) {
        const runtime = runtimeById.get(session.id);
        const live = runtime
          ? ` [${runtime.busy ? "agent running" : runtime.attached ? "live, attached" : "live, detached"}]`
          : "";
        console.log(
          `${session.updatedAt} ${session.name ?? session.id} (${session.messageCount} messages)${live} ${session.cwd}`,
        );
        console.log(`  ${resumeCommand(session.id)}`);
      }
    });
}

function registerMaintenanceCommands(program: Command): void {
  program
    .command("update")
    .description("update the active installation and verify the result")
    .action(async () => {
      const { runUpdate } = await import("./commands/update.js");
      await runUpdate();
    });

  program
    .command("authorize-pentest")
    .description("store the pentest authorization acknowledgement")
    .argument("<ack>", "type AGREE to acknowledge")
    .action((ack: string) => {
      if (ack !== "AGREE") throw new Error("Type AGREE to continue");
      updateConfig({ pentestAuthorized: true });
      console.log(
        "Pentest authorization acknowledgement stored. Only test systems you own or have written permission to test.",
      );
    });
}

function registerPrivacyCommands(program: Command): void {
  const privacyCommand = program
    .command("privacy")
    .description("control retention, private mode, and clear stored data");

  privacyCommand
    .command("status")
    .description("show retention and private-mode status")
    .action(() => {
      const cfg = getConfig();
      console.log(
        `privateMode=${cfg.privateMode}  historyRetentionLimit=${cfg.historyRetentionLimit || "unlimited"}`,
      );
    });

  privacyCommand
    .command("on")
    .description("enable private mode (no history persisted)")
    .action(() => {
      updateConfig({ privateMode: true });
      console.log("privateMode=on");
    });

  privacyCommand
    .command("off")
    .description("disable private mode")
    .action(() => {
      updateConfig({ privateMode: false });
      console.log("privateMode=off");
    });

  privacyCommand
    .command("retention")
    .description(
      "set or show how many sessions to keep in history (0=unlimited)",
    )
    .argument("[limit]", "numeric limit")
    .action((limit?: string) => {
      if (limit === undefined) {
        console.log(
          `historyRetentionLimit=${getConfig().historyRetentionLimit || "unlimited"}`,
        );
        return;
      }
      const n = Math.max(0, Math.floor(Number(limit)));
      if (!Number.isFinite(n))
        throw new Error("limit must be a non-negative number");
      updateConfig({ historyRetentionLimit: n });
      console.log(`historyRetentionLimit=${n || "unlimited"}`);
    });

  registerClearCommands(privacyCommand);
}

function registerClearCommands(privacyCommand: Command): void {
  privacyCommand
    .command("clear-history")
    .description("delete all saved chat history")
    .action(async () => {
      const { clearAllHistory } = await import("./store/history.js");
      const r = await clearAllHistory();
      console.log(`history cleared (${r.detail || "ok"})`);
    });

  privacyCommand
    .command("clear-logs")
    .description("delete all audit logs")
    .action(async () => {
      const { clearAuditLogs } = await import("./store/logs.js");
      const r = await clearAuditLogs();
      console.log(`audit logs cleared (${r.removed} files)`);
    });

  privacyCommand
    .command("clear-artifacts")
    .description(
      "delete saved tool artifacts (~/.clai/outputs and per-session temp folders)",
    )
    .action(async () => {
      const { clearArtifacts } = await import("./store/logs.js");
      const r = await clearArtifacts();
      console.log(`artifacts cleared (${r.removed} files)`);
    });

  privacyCommand
    .command("clear-all")
    .description("delete history, logs, and artifacts")
    .action(async () => {
      const { clearAllHistory } = await import("./store/history.js");
      const { clearAuditLogs, clearArtifacts } =
        await import("./store/logs.js");
      const a = await clearAllHistory();
      const b = await clearAuditLogs();
      const c = await clearArtifacts();
      console.log(
        `history (${a.detail || "ok"}); logs (${b.removed}); artifacts (${c.removed})`,
      );
    });
}

main().catch((error) => {
  try {
    printError(error);
  } catch {
    try { process.stderr.write(`clai fatal: ${error}\n`); } catch { }
  }
  if (!process.exitCode) {
    process.exitCode = 1;
  }
});

process.on('uncaughtException', (err) => {
  try { console.error(`clai: uncaught error: ${formatRuntimeError(err)}`); } catch { }
  process.exitCode = 1;
});
process.on('unhandledRejection', (reason) => {
  try { console.error(`clai: unhandled rejection: ${formatRuntimeError(reason)}`); } catch { }
  process.exitCode = 1;
});
