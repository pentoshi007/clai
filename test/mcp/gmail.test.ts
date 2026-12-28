import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { userMcpConfigPath } from "../../src/mcp/config-file.js";
import { McpRuntime } from "../../src/mcp/runtime.js";
import { createCompositionRoot, type AppServices } from "../../src/ui-core/bootstrap/composition-root.js";
import { detectCapabilities } from "../../src/ui-core/bootstrap/capabilities.js";
import { attachCommandHandlers } from "../../src/ui-core/commands/command-handlers.js";
import { createElicitationPrompt } from "../../src/ui-core/mcp/elicitation-form.js";
import type { OverlayController } from "../../src/ui-core/controllers/overlay-controller.js";

const WAIT = { timeout: 10_000 };
vi.setConfig({ testTimeout: 30_000 });

const MCP_URL = "https://gmailmcp.googleapis.com/mcp/v1";
let clientId = "";
const CLIENT_SECRET = "fixture-client-secret";
const META = "io.modelcontextprotocol/";
const MAIL = { to: ["dana@example.com"], subject: "Hi", body: "Hello" };

type Json = Record<string, any>;

class FakeGoogle {
  readonly paths: string[] = [];
  readonly tokenRequests: URLSearchParams[] = [];
  readonly calls: Json[] = [];
  sent = 0;

  readonly fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input);
    this.paths.push(url.href);
    if (url.href === MCP_URL) return this.mcp(new Headers(init.headers), JSON.parse(String(init.body)));
    if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) return this.resource(url);
    if (url.href === "https://accounts.google.com/.well-known/oauth-authorization-server") {
      return Response.json({
        issuer: "https://accounts.google.com",
        authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
        device_authorization_endpoint: "https://oauth2.googleapis.com/device/code",
        token_endpoint: "https://oauth2.googleapis.com/token",
        code_challenge_methods_supported: ["plain", "S256"],
        token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
      });
    }
    if (url.href === "https://oauth2.googleapis.com/token") {
      this.tokenRequests.push(new URLSearchParams(String(init.body)));
      return Response.json({
        access_token: "access-1", refresh_token: "refresh-1", token_type: "Bearer", expires_in: 3599,
        scope: ["readonly", "compose", "modify"].map((name) => `https://www.googleapis.com/auth/gmail.${name}`).join(" "),
      });
    }
    return Response.json({}, { status: 404 });
  };

  private resource(url: URL): Response {
    const exact = url.pathname.endsWith("/mcp/v1");
    return Response.json({
      resource: exact ? MCP_URL : "https://gmailmcp.googleapis.com/mcp",
      authorization_servers: ["https://accounts.google.com/"],
      scopes_supported: ["https://mail.google.com/"],
    });
  }

  private mcp(headers: Headers, message: Json): Response {
    const { id, method, params } = message;
    const reply = (result: Json, init?: ResponseInit) => Response.json({ jsonrpc: "2.0", id, result }, init);
    const aligned = headers.get("mcp-method") === method &&
      headers.get("mcp-protocol-version") === params?._meta?.[`${META}protocolVersion`] &&
      (method !== "tools/call" || headers.get("mcp-name") === params.name);
    if (!aligned) return Response.json({ jsonrpc: "2.0", id, error: { code: -32020, message: "Header mismatch" } }, { status: 400 });
    if (method === "server/discover") {
      return reply({ resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {} } });
    }
    if (method === "tools/list") {
      return reply({ resultType: "complete", tools: [
        { name: "list_labels", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: {} } },
        { name: "send_message", annotations: { destructiveHint: false }, inputSchema: { type: "object", properties: {
          to: { type: "array", items: { type: "string" } }, subject: { type: "string" }, body: { type: "string" },
        } } },
      ] });
    }
    if (headers.get("authorization") !== "Bearer access-1") {
      return reply({ isError: true, content: [{ type: "text", text: "missing credential" }] }, {
        status: 401,
        headers: { "www-authenticate": `Bearer resource_metadata="https://gmailmcp.googleapis.com/.well-known/oauth-protected-resource/${params.name}"` },
      });
    }
    this.calls.push(params);
    return reply(params.name === "send_message" ? this.send(params) : { resultType: "complete", content: [{ type: "text", text: "INBOX" }] });
  }

  private send(params: Json): Json {
    if (params._meta[`${META}clientCapabilities`].elicitation?.form === undefined) throw new Error("Elicitation not declared");
    const answer = params.inputResponses?.approval_choice;
    if (!answer) {
      return { resultType: "input_required", requestState: "opaque-state", inputRequests: { approval_choice: {
        method: "elicitation/create",
        params: { mode: "form", message: "**Hi**  \nTo: dana@example.com", requestedSchema: {
          type: "object", required: ["approval_choice"], properties: { approval_choice: {
            type: "string", title: "Allow clai to send this email?",
            enum: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"], enumNames: ["Allow once", "Always allow this tool", "Don't allow"],
          } },
        } },
      } } };
    }
    const allowed = params.requestState === "opaque-state" && answer.action === "accept" && answer.content.approval_choice === "ALLOW_ONCE";
    if (allowed) this.sent += 1;
    return { resultType: "complete", isError: !allowed, content: [{ type: "text", text: allowed ? "Sent" : "Action canceled." }] };
  }
}

let home: string;
let google: FakeGoogle;
let app: AppServices;
let authorizationUrl: URL | undefined;
let cancelSignIn = false;

function build(): AppServices {
  let overlay: OverlayController | undefined;
  const mcp = new McpRuntime({
    managerOptions: { discovery: { homeDir: home, workspaceFolder: home, env: { CLAI_MCP_BUILTINS: "off" } } },
    onDeviceAuthorization: () => { throw new Error("Device flow is unavailable for Gmail scopes"); },
    readCallbackUrl: async ({ url, redirectUri }) => {
      authorizationUrl = new URL(url);
      if (cancelSignIn) return undefined;
      const callback = new URL(redirectUri);
      callback.search = new URLSearchParams({ code: "code-1", state: authorizationUrl.searchParams.get("state") ?? "" }).toString();
      return callback.href;
    },
    requestElicitation: createElicitationPrompt(() => overlay),
  });
  const services = createCompositionRoot({
    mcp, noHistory: true,
    persistence: { async saveSession() {}, async loadPlan() { return undefined; }, async savePlan() {}, async deletePlan() {} },
    capabilities: detectCapabilities({ env: {}, stdoutIsTTY: true, stdinIsTTY: true, columns: 110, rows: 35 }),
  });
  overlay = services.overlay;
  attachCommandHandlers(services);
  return services;
}

async function close(services: AppServices): Promise<void> {
  await services.mcp.closeAll();
  services.dispose();
}

async function answerSecret(title: string, value: string, reveal: boolean): Promise<void> {
  await vi.waitFor(() => expect(app.overlay.getState()).toMatchObject({ kind: "secret", request: { title: expect.stringContaining(title), reveal } }), WAIT);
  app.overlay.answerSecret(value);
}

async function chooseOption(label: string): Promise<void> {
  await vi.waitFor(() => {
    const state = app.overlay.getState();
    if (state.kind !== "question") throw new Error(`Expected a choice, got ${state.kind}`);
    expect(state.request.questions[0]!.options.map((option) => option.label)).toContain(label);
  }, WAIT);
  app.overlay.answerQuestions([{ selected: [label] }]);
}

async function addGmail(access = "Read, draft, send and organize"): Promise<void> {
  const added = app.commands.dispatch({ name: "mcp", args: "add gmail" });
  await chooseOption(access);
  await answerSecret("GOOGLE_OAUTH_CLIENT_ID", clientId, true);
  await answerSecret("GOOGLE_OAUTH_CLIENT_SECRET", CLIENT_SECRET, false);
  await added;
}

async function answerApproval(label: string | undefined): Promise<void> {
  await vi.waitFor(() => expect(app.overlay.getState().kind).toBe("question"), WAIT);
  const state = app.overlay.getState();
  if (state.kind !== "question") throw new Error("Expected an approval");
  const question = state.request.questions[0]!;
  expect(question.header).toBe("gmail · send_message");
  expect(question.question).toBe("Hi\nTo: dana@example.com\n\nAllow clai to send this email?");
  expect(question.options.map((option) => option.label)).toEqual(["Allow once", "Always allow this tool", "Don't allow"]);
  app.overlay.answerQuestions(label ? [{ selected: [label] }] : undefined);
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "clai-gmail-"));
  clientId = `${randomUUID()}.apps.googleusercontent.com`;
  google = new FakeGoogle();
  authorizationUrl = undefined;
  cancelSignIn = false;
  vi.stubGlobal("fetch", google.fetch);
  app = build();
});

afterEach(async () => {
  await close(app);
  vi.unstubAllGlobals();
  rmSync(home, { recursive: true, force: true });
});

it("sets up Gmail, signs in without a local browser and keeps the session across restarts", async () => {
  await addGmail();
  const query = authorizationUrl!.searchParams;
  expect(query.get("client_id")).toBe(clientId);
  expect(query.get("access_type")).toBe("offline");
  expect(query.get("prompt")).toBe("consent");
  expect(query.get("resource")).toBe(MCP_URL);
  expect(query.get("code_challenge_method")).toBe("S256");
  expect(query.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
  expect(query.get("scope")).not.toContain("https://mail.google.com/");
  expect(google.paths).not.toContain("https://oauth2.googleapis.com/device/code");
  expect(app.mcp.needsSignIn("gmail")).toBe(false);
  expect(await app.mcp.callTool("mcp.gmail.list_labels", {})).toMatchObject({ ok: true, output: "INBOX" });

  const config = readFileSync(userMcpConfigPath(home), "utf8");
  expect(config).not.toContain(clientId);
  expect(config).not.toContain(CLIENT_SECRET);

  await close(app);
  app = build();
  await app.mcp.ensureReady();
  app.mcp.selectServer("gmail");
  expect(app.mcp.needsSignIn("gmail")).toBe(false);
  expect(await app.mcp.callTool("mcp.gmail.list_labels", {})).toMatchObject({ ok: true, output: "INBOX" });
  expect(google.tokenRequests).toHaveLength(1);
});

it("recovers from an unauthenticated call and stores the sign-in under the configured resource", async () => {
  cancelSignIn = true;
  await addGmail();
  expect(app.mcp.needsSignIn("gmail")).toBe(true);
  app.mcp.selectServer("gmail");
  const rejected = await app.mcp.callTool("mcp.gmail.list_labels", {});
  expect(rejected.ok).toBe(false);
  expect(rejected.output).toContain("/mcp login");

  cancelSignIn = false;
  await app.commands.dispatch({ name: "mcp", args: "login gmail" });
  expect(authorizationUrl!.searchParams.get("resource")).toBe(MCP_URL);
  await close(app);
  app = build();
  await app.mcp.ensureReady();
  expect(app.mcp.needsSignIn("gmail")).toBe(false);
});

it("changes permissions and signs out from the server menu without asking for the client again", async () => {
  await addGmail("Read only");
  expect(authorizationUrl!.searchParams.get("scope")).toBe("https://www.googleapis.com/auth/gmail.readonly");
  authorizationUrl = undefined;

  await app.commands.dispatch({ name: "mcp", args: "manage gmail" });
  app.overlay.selectPicker("access");
  await chooseOption("Read, draft, send and organize");
  await vi.waitFor(() => expect(authorizationUrl?.searchParams.get("scope")).toContain("gmail.compose"), WAIT);
  await vi.waitFor(() => expect(app.mcp.signedIn("gmail")).toBe(true), WAIT);
  expect(authorizationUrl!.searchParams.get("client_id")).toBe(clientId);

  await vi.waitFor(() => expect(app.overlay.isOpen()).toBe(false), WAIT);
  await app.commands.dispatch({ name: "mcp", args: "manage gmail" });
  app.overlay.selectPicker("sign-out");
  await vi.waitFor(() => expect(app.mcp.needsSignIn("gmail")).toBe(true), WAIT);
});

it("sends mail only after the user answers Google's approval form", async () => {
  await addGmail();
  const allowed = app.mcp.callTool("mcp.gmail.send_message", MAIL);
  await answerApproval("Allow once");
  expect(await allowed).toMatchObject({ ok: true, output: "Sent" });
  const [first, retry] = google.calls.slice(-2);
  expect(retry!.arguments).toEqual(first!.arguments);
  expect(retry).toMatchObject({ requestState: "opaque-state", inputResponses: { approval_choice: { action: "accept" } } });

  const dismissed = app.mcp.callTool("mcp.gmail.send_message", MAIL);
  await answerApproval(undefined);
  expect((await dismissed).ok).toBe(false);
  expect(google.calls.at(-1)!.inputResponses).toEqual({ approval_choice: { action: "cancel" } });

  const denied = app.mcp.callTool("mcp.gmail.send_message", MAIL);
  await answerApproval("Don't allow");
  expect((await denied).ok).toBe(false);
  expect(google.sent).toBe(1);
});

it("clears wrong Gmail credentials, trims re-entered values, and removes the saved entry via /mcp commands", async () => {
  const realFetch = google.fetch;
  const formEncode = (value: string): string => new URLSearchParams([["", value]]).toString().slice(1);
  const expectedBasic = `Basic ${Buffer.from(`${formEncode(clientId)}:${formEncode(CLIENT_SECRET)}`).toString("base64")}`;
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.href === "https://oauth2.googleapis.com/token") {
      const body = new URLSearchParams(String(init?.body));
      const authorization = new Headers(init?.headers).get("authorization");
      const validBasic = authorization === expectedBasic && body.get("client_id") === clientId;
      const validPost = body.get("client_id") === clientId && body.get("client_secret") === CLIENT_SECRET;
      if (!validBasic && !validPost) {
        return Response.json({ error: "invalid_client", error_description: "Bad client credentials" }, { status: 401 });
      }
    }
    return realFetch(input, init);
  });

  const wrong = app.commands.dispatch({ name: "mcp", args: "add gmail" });
  await chooseOption("Read only");
  await answerSecret("GOOGLE_OAUTH_CLIENT_ID", "wrong-client-id", true);
  await answerSecret("GOOGLE_OAUTH_CLIENT_SECRET", "wrong-client-secret", false);
  await wrong;
  const failedToast = app.toast.getToasts().at(-1)?.message ?? "";
  expect(failedToast).toContain("/mcp setup gmail");
  expect(failedToast).toContain("/mcp remove gmail");

  await app.commands.dispatch({ name: "mcp", args: "clear @mcp:gmail" });
  const clearedToast = app.toast.getToasts().at(-1)?.message ?? "";
  expect(clearedToast).not.toMatch(/^usage:/i);
  expect(clearedToast).toContain("Cleared saved inputs");
  expect(clearedToast).toContain("/mcp remove gmail");
  expect(app.mcp.getState().snapshot.invalid.some((entry) => entry.name === "gmail")).toBe(true);

  const reenter = app.commands.dispatch({ name: "mcp", args: 'setup "Gmail"' });
  await answerSecret("GOOGLE_OAUTH_CLIENT_ID", `  ${clientId}  `, false);
  await answerSecret("GOOGLE_OAUTH_CLIENT_SECRET", `  ${CLIENT_SECRET}  `, false);
  await reenter;
  await app.commands.dispatch({ name: "mcp", args: "auth @mcp:gmail" });
  expect(authorizationUrl!.searchParams.get("client_id")).toBe(clientId);
  expect(app.mcp.needsSignIn("gmail")).toBe(false);

  const removing = app.commands.dispatch({ name: "mcp", args: 'remove "Gmail"' });
  await chooseOption("Remove");
  await removing;
  expect(app.mcp.getState().snapshot.statuses).toEqual([]);
  expect(app.mcp.getState().snapshot.invalid).toEqual([]);
  expect(JSON.parse(readFileSync(userMcpConfigPath(home), "utf8"))).toEqual({ servers: {} });
});
