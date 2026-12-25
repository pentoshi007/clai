import { describe, expect, it } from "vitest";
import { decodeMcpServerSnippet } from "../../src/mcp/config-file.js";
import { isPlaceholder, separateMcpInputs } from "../../src/mcp/import-inputs.js";
import { directRemoteEntry, looksLikePastedServer, parsePastedServer } from "../../src/mcp/pasted-server.js";

function parse(text: string, env: Record<string, string> = {}) {
  const pasted = parsePastedServer(text, env);
  if (!pasted.ok) throw new Error(pasted.error);
  return pasted;
}

describe("pasted MCP servers", () => {
  it.each([
    ["https://mcp.linear.app/mcp", "linear", { url: "https://mcp.linear.app/mcp" }],
    ["https://mcp.example.com/sse", "example", { type: "sse", url: "https://mcp.example.com/sse" }],
    ["npx -y @acme/mcp-server-docs@latest --root .", "docs", { command: "npx", args: ["-y", "@acme/mcp-server-docs@latest", "--root", "."] }],
    ["API_KEY='a b' uvx mcp-server-time", "time", { command: "uvx", args: ["mcp-server-time"], env: { API_KEY: "a b" } }],
  ])("reads %s", (text, name, entry) => {
    expect(looksLikePastedServer(text)).toBe(true);
    expect(parse(text)).toEqual({ ok: true, named: false, snippet: { name, entry } });
  });

  it("does not mistake catalog names for definitions", () => {
    for (const name of ["gmail", "brave-search", "guided", "sequential-thinking"]) expect(looksLikePastedServer(name)).toBe(false);
  });

  it("accepts remote URL fields used by other clients", () => {
    for (const field of ["serverUrl", "httpUrl"]) {
      expect(decodeMcpServerSnippet(JSON.stringify({ mcpServers: { a: { [field]: "https://a.test/mcp" } } })))
        .toEqual({ ok: true, snippet: { name: "a", entry: { url: "https://a.test/mcp" } } });
    }
  });

  it("maps shell-style variables to environment references", () => {
    const text = JSON.stringify({ a: { command: "a", args: ["${TOKEN}", "${REGION:-eu}", "${workspaceFolder}"] } });
    expect(parse(text).snippet.entry.args).toEqual(["${env:TOKEN}", "eu", "${workspaceFolder}"]);
    expect(parse(text, { REGION: "us" }).snippet.entry.args).toEqual(["${env:TOKEN}", "${env:REGION}", "${workspaceFolder}"]);
  });

  it("connects mcp-remote definitions directly and keeps unsupported ones untouched", () => {
    expect(directRemoteEntry({ command: "npx", args: ["-y", "mcp-remote@latest", "https://a.test/sse"] }))
      .toEqual({ type: "sse", url: "https://a.test/sse" });
    expect(directRemoteEntry({ command: "npx", args: ["mcp-remote", "https://a.test/mcp", "--header", "Authorization:${env:AUTH}"], env: { AUTH: "Bearer <token>" } }))
      .toEqual({ url: "https://a.test/mcp", headers: { Authorization: "Bearer <token>" } });
    expect(directRemoteEntry({ command: "npx", args: ["mcp-remote", "https://a.test/mcp", "--static-oauth-client-info", "{}"] })).toBeUndefined();
    expect(directRemoteEntry({ command: "npx", args: ["-y", "other"] })).toBeUndefined();
    expect(directRemoteEntry({ url: "https://a.test/mcp" })).toBeUndefined();
  });
});

describe("pasted credentials", () => {
  it("tells placeholders from real values", () => {
    for (const value of ["YOUR_API_KEY", "<token>", "your-key-here", "sk-xxxx", "ghp_****", "api_key", "[api-key]", "INSERT_TOKEN"]) {
      expect(isPlaceholder(value), value).toBe(true);
    }
    for (const value of ["sk-live-9f8a7b", "production", "[\"a\"]", "{\"a\":1}", "my-workspace", "/tmp/data"]) {
      expect(isPlaceholder(value), value).toBe(false);
    }
  });

  it("asks for placeholders and keeps real secrets out of the definition", () => {
    const { entry, values } = separateMcpInputs({ name: "a", entry: {
      command: "npx",
      args: ["-y", "pkg", "--api-key", "real-1", "--token=real-2", "--port=3000", "--header", "Authorization: Bearer YOUR_TOKEN", "--project", "<project>"],
      env: { API_KEY: "YOUR_API_KEY", WORKSPACE: "<workspace id>", REGION: "eu", HEADERS: "{\"Authorization\":\"Bearer ntn_****\"}" },
    } });
    expect(entry.args).toEqual(["-y", "pkg", "--api-key", "${input:api-key}", "--token=${input:token}", "--port=3000",
      "--header", "Authorization: Bearer ${input:Authorization}", "--project", "${input:project}"]);
    expect(entry.env).toEqual({ API_KEY: "${input:API_KEY}", WORKSPACE: "${input:WORKSPACE}", REGION: "eu",
      HEADERS: "{\"Authorization\":\"Bearer ${input:ntn}\"}" });
    expect(values).toEqual({ "input:api-key": "real-1", "input:token": "real-2" });
  });

  it("protects keys in remote URLs", () => {
    const url = "https://a.test/mcp?apiKey=real&region=eu&profile=YOUR_PROFILE";
    const { entry, values } = separateMcpInputs({ name: "a", entry: { url } });
    expect(entry.url).toBe("https://a.test/mcp?apiKey=${input:apiKey}&region=eu&profile=${input:profile}");
    expect(values).toEqual({ "input:apiKey": "real" });
  });
});
