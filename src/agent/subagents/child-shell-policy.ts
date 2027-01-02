import { resolve } from "node:path";
import { commandVerdict, type CommandCheck } from "../../safety/shell-execution.js";
import { gitSubcommandIndex } from "../../safety/shell-filesystem-effects.js";
import type { PermissionWord } from "../../safety/shell-permission-words.js";
import { resolveToolPath } from "../project-root.js";
import { ownedWriteRefusal, type ClaimOwner } from "./claims.js";
import { shellWrites } from "./write-boundary.js";

export interface ChildCommandContext {
  readonly cwd: string;
  readonly isolation: "shared" | "worktree";
  readonly windowsShell: boolean;
  readonly ownerOf: (path: string, includeDescendants?: boolean) => ClaimOwner | undefined;
}

export const SHARED_TREE_ENV: Readonly<Record<string, string>> = Object.freeze({ GIT_OPTIONAL_LOCKS: "0" });

const GIT_REWRITES = new Set([
  "checkout", "switch", "restore", "reset", "clean", "merge", "rebase", "pull", "cherry-pick", "revert", "am", "commit",
  "rm", "mv", "sparse-checkout", "push", "update-ref", "replace", "filter-branch", "gc", "prune",
]);
const GIT_READ_ONLY_ACTIONS: Readonly<Record<string, { readonly allowed: ReadonlySet<string>; readonly bare: string }>> = {
  stash: { allowed: new Set(["list", "show"]), bare: "push" },
  worktree: { allowed: new Set(["list"]), bare: "list" },
  notes: { allowed: new Set(["list", "show"]), bare: "list" },
};
const GIT_WRITE_ACTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  submodule: new Set(["update", "add", "deinit"]),
  reflog: new Set(["expire", "delete"]),
};
const GIT_BRANCH_LIST_FLAGS = /^(?:-[arlvi]|-vv|--(?:all|remotes|list|verbose|show-current|ignore-case|omit-empty|no-color|no-column|no-abbrev)|--(?:color|column)(?:=.+)?|--(?:sort|format|abbrev)=.+|--(?:contains|no-contains|merged|no-merged|points-at)=.+)$/;
const GIT_TAG_LIST_FLAGS = /^(?:-[liv]|-n\d*|--(?:list|verify|ignore-case|omit-empty|no-color|no-column)|--(?:color|column)(?:=.+)?|--(?:sort|format)=.+|--(?:contains|no-contains|merged|no-merged|points-at)=.+)$/;
const GIT_VALUE_LIST_FLAGS = /^--(?:contains|no-contains|merged|no-merged|points-at)$/;
const GIT_APPLY_CHECKS = new Set(["--check", "--stat", "--numstat", "--summary"]);

const DEPENDENCY_ACTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  npm: new Set(["install", "i", "in", "ci", "add", "uninstall", "un", "remove", "rm", "r", "unlink", "update", "up", "upgrade", "dedupe", "prune", "link", "rebuild"]),
  pnpm: new Set(["install", "i", "add", "remove", "rm", "uninstall", "un", "update", "up", "upgrade", "link", "unlink", "prune", "rebuild", "import", "fetch"]),
  yarn: new Set(["install", "add", "remove", "upgrade", "up", "link", "unlink"]),
  bun: new Set(["install", "i", "add", "remove", "rm", "update", "link", "unlink"]),
  uv: new Set(["add", "remove", "sync", "lock"]),
  poetry: new Set(["add", "remove", "install", "update", "lock"]),
  pipenv: new Set(["install", "uninstall", "update", "lock", "sync"]),
  cargo: new Set(["add", "remove", "install", "uninstall", "update"]),
  gem: new Set(["install", "uninstall", "update"]),
  bundle: new Set(["install", "add", "remove", "update", "lock"]),
  composer: new Set(["install", "require", "remove", "update"]),
  dotnet: new Set(["add", "remove"]),
};
const PIP_ACTIONS = new Set(["install", "uninstall"]);
const GO_MOD_ACTIONS = new Set(["tidy", "edit", "vendor"]);
const PIP = /^pip\d*(?:\.\d+)?$/;
const PYTHON = /^python\d*(?:\.\d+)?$/;

const YARN_QUERIES: ReadonlySet<string> = new Set(["--version", "-v", "--help", "-h"]);
const DEPENDENCY_REFUSAL = "Installing from a worktree changes the main tree's dependencies. Report the needed change under Handoff.";

function gitRefusalText(subcommand: string): string {
  return `git ${subcommand} can overwrite other agents' work or shared history; only the parent runs it. Report the needed step under Handoff.`;
}

function firstAction(args: readonly string[]): string | undefined {
  return args.find((arg) => !arg.startsWith("-"));
}

function actionAfter(args: readonly string[], word: string): string | undefined {
  return firstAction(args.slice(args.indexOf(word) + 1));
}

function gitRefListing(subcommand: "branch" | "tag", args: readonly string[]): boolean {
  const flags = subcommand === "branch" ? GIT_BRANCH_LIST_FLAGS : GIT_TAG_LIST_FLAGS;
  const allowsNames = args.some((arg) => arg === "-l" || arg === "--list" || (subcommand === "tag" && (arg === "-v" || arg === "--verify")));
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (GIT_VALUE_LIST_FLAGS.test(arg)) index++;
    else if (arg.startsWith("-") ? !flags.test(arg) : !allowsNames) return false;
  }
  return true;
}

function gitActionRewrites(subcommand: string, args: readonly string[]): boolean {
  const readOnly = GIT_READ_ONLY_ACTIONS[subcommand];
  if (readOnly) return !readOnly.allowed.has(firstAction(args) ?? readOnly.bare);
  const writes = GIT_WRITE_ACTIONS[subcommand];
  if (writes) return writes.has(firstAction(args) ?? "");
  if (subcommand === "branch" || subcommand === "tag") return !gitRefListing(subcommand, args);
  if (subcommand === "apply") return args.includes("--apply") || !args.some((arg) => GIT_APPLY_CHECKS.has(arg));
  return GIT_REWRITES.has(subcommand);
}

function gitRewrite(args: readonly PermissionWord[]): string | undefined {
  const index = gitSubcommandIndex(args);
  if (index < 0) return undefined;
  const subcommand = args[index]!.value;
  return gitActionRewrites(subcommand, args.slice(index + 1).map(({ value }) => value)) ? subcommand : undefined;
}

function pythonModuleAction(args: readonly string[]): string | undefined {
  const module = args.indexOf("-m");
  return module >= 0 && args[module + 1] === "pip" ? firstAction(args.slice(module + 2)) : undefined;
}

function pipAction(name: string, args: readonly string[]): string | undefined {
  if (PIP.test(name)) return firstAction(args);
  if (PYTHON.test(name)) return pythonModuleAction(args);
  return name === "uv" && firstAction(args) === "pip" ? actionAfter(args, "pip") : undefined;
}

function goChangesModules(args: readonly string[]): boolean {
  const action = firstAction(args);
  return action === "get" || (action === "mod" && GO_MOD_ACTIONS.has(actionAfter(args, "mod") ?? ""));
}

function changesDependencies(name: string, args: readonly string[]): boolean {
  if (args.includes("--dry-run")) return false;
  const pip = pipAction(name, args);
  if (pip !== undefined) return PIP_ACTIONS.has(pip);
  if (name === "go") return goChangesModules(args);
  const action = firstAction(args);
  if (action === undefined) return name === "yarn" && !args.some((arg) => YARN_QUERIES.has(arg));
  return DEPENDENCY_ACTIONS[name]?.has(action) === true;
}

const gitRewriteCheck: CommandCheck = (name, args) => name === "git" ? gitRewrite(args) : undefined;

export function rewritingGitSubcommand(command: string, windowsShell: boolean): string | undefined {
  return commandVerdict(command, gitRewriteCheck, windowsShell, 0);
}

function childCheck(isolation: ChildCommandContext["isolation"]): CommandCheck {
  return (name, args) => {
    const git = gitRewriteCheck(name, args);
    if (git !== undefined) return gitRefusalText(git);
    const worktreeInstall = isolation === "worktree" && changesDependencies(name, args.map(({ value }) => value));
    return worktreeInstall ? DEPENDENCY_REFUSAL : undefined;
  };
}

function ownedTargetRefusal(command: string, context: ChildCommandContext): string | undefined {
  if (context.isolation !== "shared") return undefined;
  const call = { name: "shell.exec", args: { command, cwd: context.cwd } };
  for (const target of shellWrites(call, context.cwd, context.windowsShell)) {
    if (target.dynamic) continue;
    const path = target.homeExpansion ? resolveToolPath(target.path) : resolve(target.cwd, target.path);
    const owner = context.ownerOf(path, !target.mkdir);
    if (owner) return ownedWriteRefusal(path, owner);
  }
  return undefined;
}

export function childCommandRefusal(command: string, context: ChildCommandContext): string | undefined {
  return commandVerdict(command, childCheck(context.isolation), context.windowsShell, 0) ?? ownedTargetRefusal(command, context);
}
