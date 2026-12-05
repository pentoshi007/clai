import type { Command } from "commander";
import { SCOPE_PHASES, parseScopeConfig } from "../store/scope-config.js";
import { addScopeRules, clearScope, clearSessionScope, getScopePath, getSessionScopeStatus, isScopeActive, loadScope, saveScope, saveSessionScope } from "../store/scope.js";

interface ScopeDestination {
  session?: string;
}

interface ScopeListOptions extends ScopeDestination {
  targets?: string;
  exclude?: string;
}

interface NewScopeOptions extends ScopeListOptions {
  phases?: string;
  ports?: string;
  paths?: string;
  methods?: string;
  name?: string;
  note?: string;
  expires?: string;
  maxRate?: string;
  maxConcurrency?: string;
}

function list(raw: string | undefined): string[] | undefined {
  return raw?.split(",").map((entry) => entry.trim()).filter(Boolean);
}

function numeric(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  return /^\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : Number.NaN;
}

function sessionOption(raw: string): string {
  const id = raw.trim();
  if (!id) throw new Error("--session requires a session id");
  return id;
}

async function showScope(options: ScopeDestination): Promise<void> {
  const session = options.session;
  const result = session ? await getSessionScopeStatus(session) : { source: "default", scope: await loadScope() };
  const { scope, source } = result;
  if (scope?.configurationError) throw new Error("Engagement scope is invalid or unreadable. Define a new scope or explicitly clear it.");
  if (!scope) {
    console.log(session ? `No engagement rules apply to session ${session} (source: ${source}).` : `No default engagement scope configured.\n  expected at: ${getScopePath()}`);
    return;
  }
  console.log(JSON.stringify(scope, null, 2));
  console.log(`  status: ${isScopeActive(scope) ? "active" : "expired"}`);
  console.log(session ? `  session: ${session} (source: ${source})` : "  applies to sessions without an explicit /scope binding.");
}

async function createScope(options: NewScopeOptions): Promise<void> {
  const scope = parseScopeConfig({
    name: options.name,
    authorizedTargets: list(options.targets) ?? [],
    excludedTargets: list(options.exclude),
    allowedPhases: list(options.phases),
    allowedPorts: list(options.ports)?.map(numeric),
    allowedPaths: list(options.paths),
    allowedMethods: list(options.methods),
    authorizationNote: options.note,
    createdAt: new Date().toISOString(),
    expiresAt: options.expires,
    maxRate: numeric(options.maxRate),
    maxConcurrency: numeric(options.maxConcurrency),
  });
  if (options.session) await saveSessionScope(options.session, scope);
  else await saveScope(scope);
  console.log(`Saved ${options.session ? "session" : "default"} scope: ${scope.authorizedTargets.length} in scope, ${scope.excludedTargets?.length ?? 0} excluded.`);
}

async function appendTargets(targets: string | undefined, options: ScopeListOptions): Promise<void> {
  if (targets !== undefined && options.targets !== undefined) throw new Error("Use either a positional target list or --targets, not both.");
  const scope = await addScopeRules({ authorizedTargets: list(targets ?? options.targets) ?? [], excludedTargets: list(options.exclude) ?? [] }, options.session);
  console.log(`Saved ${options.session ? "session" : "default"} scope: ${scope.authorizedTargets.length} in scope, ${scope.excludedTargets?.length ?? 0} excluded.`);
}

async function clearSelectedScope(options: ScopeDestination): Promise<void> {
  if (options.session) {
    await clearSessionScope(options.session);
    console.log(`Engagement scope cleared for session ${options.session}.`);
    return;
  }
  await clearScope();
  console.log(`Engagement scope cleared (${getScopePath()}).`);
}

export function registerScopeCommands(program: Command): void {
  const scope = program.command("scope").description("manage a session scope with --session, or manage the default for unbound sessions");
  scope.command("show").description("print the effective scope").option("--session <id>", "session id", sessionOption).action(showScope);
  scope.command("new")
    .description("define a new scope with authorized or excluded targets")
    .option("--session <id>", "session id", sessionOption)
    .option("--targets <list>", "comma-separated authorized hosts, IPs, and CIDRs")
    .option("--exclude <list>", "comma-separated no-contact targets")
    .option("--phases <list>", `comma-separated phases (${SCOPE_PHASES.join(",")})`)
    .option("--ports <list>", "comma-separated allowed destination ports")
    .option("--paths <list>", "comma-separated allowed HTTP path prefixes")
    .option("--methods <list>", "comma-separated allowed HTTP methods")
    .option("--name <name>", "engagement name")
    .option("--note <text>", "authorization note")
    .option("--expires <iso>", "scope expiry (ISO date or timestamp with timezone)")
    .option("--max-rate <n>", "max scoped tool dispatches per second per session")
    .option("--max-concurrency <n>", "max simultaneous scoped tool calls per session")
    .action(createScope);
  scope.command("add")
    .description("append authorized and excluded targets in one update")
    .argument("[targets]", "comma-separated authorized targets")
    .option("--session <id>", "session id", sessionOption)
    .option("--targets <list>", "comma-separated authorized targets")
    .option("--exclude <list>", "comma-separated no-contact targets")
    .action(appendTargets);
  scope.command("clear").description("clear the selected engagement scope").option("--session <id>", "session id", sessionOption).action(clearSelectedScope);
}
