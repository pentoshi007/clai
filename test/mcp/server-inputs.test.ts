import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { projectMcpConfigPath, writeProjectMcpServer } from "../../src/mcp/config-file.js";
import { discoverMcpServers } from "../../src/mcp/discovery.js";
import { McpInputVault } from "../../src/mcp/input-vault.js";
import { knownMcpServer, planKnownMcpInstall } from "../../src/mcp/known-servers.js";
import { McpServerInputs } from "../../src/mcp/server-inputs.js";

let root: string;
let storage: string;
let vault: McpInputVault;
const secret = "test-key-${env:OTHER_VALUE}";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "clai-inputs-"));
  storage = join(root, ".clai", "mcp-inputs", "vault.json");
  vault = new McpInputVault(root);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

it("preserves concurrent updates, encrypts private values and removes a single saved profile", async () => {
  const other = new McpInputVault(root);
  await Promise.all([vault.save("a", { token: secret }), other.save("b", { token: "second" })]);
  await other.load();
  expect(other.get("a")).toEqual({ token: secret });
  expect(other.get("b")).toEqual({ token: "second" });
  expect(readFileSync(storage, "utf8")).not.toContain(secret);
  if (process.platform !== "win32") expect(statSync(storage).mode & 0o777).toBe(0o600);
  await vault.save("a", {});
  await other.load();
  expect(other.get("a")).toEqual({});
  expect(other.get("b")).toEqual({ token: "second" });
});

it("does not overwrite a damaged store", async () => {
  await vault.save("a", { token: secret });
  writeFileSync(storage, "broken");
  await expect(vault.save("b", { token: "other" })).rejects.toThrow(/cannot be decrypted/);
  expect(readFileSync(storage, "utf8")).toBe("broken");
});

it("binds literal answers to one source, name, definition and resolved destination", async () => {
  const env = { HOST: "one.example", OTHER_VALUE: "never-substitute" };
  const options = { env, workspaceFolder: root, homeDir: root };
  const entry = { url: "https://${env:HOST}/mcp", headers: { "X-Token": "${input:key}", "X-Dept": "${env.DEPT}" } };
  const settings = new McpServerInputs(options);
  const path = projectMcpConfigPath(root);
  const target = settings.prepare("notes", path, entry);
  expect(target.fields.filter((field) => !field.available).map(({ key }) => key)).toEqual(["input:key", "env:DEPT"]);
  const values = { "input:key": secret, "env:DEPT": "sales" };
  expect(await writeProjectMcpServer(JSON.stringify({ notes: entry }), { ...options, values })).toMatchObject({ ok: true });
  await vault.save(target.id, values);
  await settings.reload();
  const result = discoverMcpServers(options, settings);
  expect(result.servers[0]?.config).toMatchObject({ headers: { "X-Token": secret, "X-Dept": "sales" } });
  expect(result.servers[0]?.secretValues).toContain(secret);
  expect(readFileSync(path, "utf8")).not.toContain(secret);
  expect(settings.prepare("other", path, entry).validation.ok).toBe(false);
  expect(settings.prepare("notes", path + "2", entry).validation.ok).toBe(false);
  expect(settings.prepare("notes", path, { ...entry, url: "https://other.example/" }).validation.ok).toBe(false);
  env.HOST = "two.example";
  expect(discoverMcpServers(options, settings).servers).toHaveLength(0);
  expect(env).not.toHaveProperty("DEPT");
});

it("resolves declared inputs in pasted definitions without applying them to other servers", async () => {
  const inputs = [{ id: "region", type: "pickString", options: ["us", "eu"], default: "eu" }, { id: "key", password: true }];
  const entry = { command: ["local", "${input:region}"], env: { KEY: "${input:key}" } };
  const options = { env: {}, workspaceFolder: root, homeDir: root };
  const values = { "input:key": secret };
  const snippet = JSON.stringify({ mcpServers: { local: entry }, inputs });
  expect(await writeProjectMcpServer(snippet, { ...options, values })).toMatchObject({ ok: true });
  const settings = new McpServerInputs(options);
  expect(discoverMcpServers(options, settings).invalid).toHaveLength(1);
  const target = settings.find("local", projectMcpConfigPath(root))!;
  expect(target.fields[0]).toMatchObject({ id: "region", options: ["us", "eu"], available: true });
  expect(target.validate(values)).toMatchObject({ ok: true, server: { config: { args: ["eu"], env: { KEY: secret } } } });
});

it("supports private bearer, named header and stdio overrides without implicit OAuth or invalid headers", () => {
  const settings = new McpServerInputs({ homeDir: root });
  const remote = settings.prepare("remote", root, { type: "sse", url: "https://example.test/mcp" });
  expect(remote.validate({ bearer: "test" })).toMatchObject({ server: { config: { auth: { kind: "bearer", token: "test" } } } });
  expect(remote.validate({ "header:X-Key": secret, "header:X-Tenant": "one" })).toMatchObject({
    server: { config: { headers: { "x-key": secret, "x-tenant": "one" }, auth: { kind: "none" } } },
  });
  expect(remote.validate({ "header:X-Key": "line\nbreak" }).ok).toBe(false);
  const local = settings.prepare("local", root, { command: "local" });
  expect(local.validate({ "variable:KEY": secret })).toMatchObject({ server: { config: { env: { KEY: secret } } } });
  expect(local.validate({ "variable:BAD NAME": secret }).ok).toBe(false);
});

it("uses bearer auth instead of a discarded stdio env block for remote Context7", () => {
  const plan = planKnownMcpInstall(knownMcpServer("context7")!, { env: { CONTEXT7_API_KEY: secret } });
  expect(plan.entry.auth).toEqual({ kind: "bearer", token: "${env:CONTEXT7_API_KEY}" });
  expect(plan.entry.env).toBeUndefined();
});
