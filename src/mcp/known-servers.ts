type JsonObject = Record<string, unknown>;

export interface KnownMcpServerSecret {
  readonly env: string;
  readonly label: string;
  readonly hint?: string | undefined;
  readonly optional?: boolean | undefined;
  readonly password?: boolean | undefined;
  readonly target?: "env" | "auth.clientId" | "auth.clientSecret" | "bearer" | undefined;
}

export interface KnownMcpAccessLevel {
  readonly label: string;
  readonly description: string;
  readonly scopes: readonly string[];
}

export interface KnownMcpServer {
  readonly accessLevels?: readonly KnownMcpAccessLevel[] | undefined;
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly homepage?: string | undefined;
  readonly requires?: string | undefined;
  readonly oauth?: boolean | undefined;
  readonly secrets: readonly KnownMcpServerSecret[];
  readonly entry: JsonObject;
  readonly defaultArgs?:
    | ((context: { workspaceFolder: string }) => readonly string[])
    | undefined;
}

export interface KnownMcpInstallPlan {
  readonly server: KnownMcpServer;
  readonly entry: JsonObject;
  readonly missingSecrets: readonly KnownMcpServerSecret[];
  readonly adoptedEnvRefs: readonly string[];
}

const ENV_REF = (name: string): string => `\${env:${name}}`;

const GMAIL_MCP_URL = "https://gmailmcp.googleapis.com/mcp/v1";
const GOOGLE_DESKTOP_CLIENT_SETUP =
  "https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=desktop&isAgent=true";

const gmailScopes = (...names: string[]): string[] => names.map((name) => `https://www.googleapis.com/auth/gmail.${name}`);
const GMAIL_ACCESS: readonly KnownMcpAccessLevel[] = [
  { label: "Read, draft, send and organize", description: "Everything except mail filters",
    scopes: gmailScopes("readonly", "compose", "modify") },
  { label: "Read only", description: "Search and read mail; nothing can be changed or sent",
    scopes: gmailScopes("readonly") },
  { label: "Full access with filters", description: "Also create mail filters",
    scopes: gmailScopes("readonly", "compose", "modify", "settings.basic") },
];

export const KNOWN_MCP_SERVERS: readonly KnownMcpServer[] = [
  {
    id: "github",
    title: "GitHub",
    summary: "Repos, issues, PRs, code search via the hosted GitHub MCP server.",
    homepage: "https://github.com/github/github-mcp-server",
    oauth: true,
    secrets: [
      {
        env: "GITHUB_OAUTH_CLIENT_ID",
        label: "GitHub OAuth App client ID (optional — enables device-code sign-in without a browser)",
        hint: "https://github.com/settings/developers",
        optional: true,
        target: "auth.clientId",
      },
    ],
    entry: {
      url: "https://api.githubcopilot.com/mcp/",
      auth: { kind: "oauth" },
    },
  },
  {
    id: "notion",
    title: "Notion",
    summary: "Search and edit Notion workspaces via the hosted Notion MCP server.",
    homepage: "https://developers.notion.com/docs/mcp",
    oauth: true,
    secrets: [],
    entry: {
      url: "https://mcp.notion.com/mcp",
      auth: { kind: "oauth" },
    },
  },
  {
    id: "gmail",
    title: "Gmail",
    accessLevels: GMAIL_ACCESS,
    summary: "Search, read, draft, send and organize email via Google's hosted Gmail MCP server.",
    homepage: "https://developers.google.com/workspace/gmail/api/guides/configure-mcp-server",
    oauth: true,
    secrets: [
      {
        env: "GOOGLE_OAUTH_CLIENT_ID",
        label: "Google OAuth client ID (Desktop app, enabled for AI-powered agents)",
        hint: GOOGLE_DESKTOP_CLIENT_SETUP,
        target: "auth.clientId",
      },
      {
        env: "GOOGLE_OAUTH_CLIENT_SECRET",
        label: "Google OAuth client secret (shown next to the client ID)",
        hint: GOOGLE_DESKTOP_CLIENT_SETUP,
        password: true,
        target: "auth.clientSecret",
      },
    ],
    entry: {
      url: GMAIL_MCP_URL,
      protocolVersion: "2026-07-28",
      auth: {
        kind: "oauth",
        authorizationServer: "https://accounts.google.com",
        resource: GMAIL_MCP_URL,
        scopes: [...GMAIL_ACCESS[0]!.scopes],
        authorizationParams: { access_type: "offline", prompt: "consent" },
        deviceFlow: false,
      },
    },
  },
  {
    id: "context7",
    title: "Context7",
    summary: "Up-to-date library documentation for the agent.",
    homepage: "https://context7.com",
    secrets: [
      {
        env: "CONTEXT7_API_KEY",
        target: "bearer",
        label: "Context7 API key (optional — raises rate limits)",
        hint: "https://context7.com/dashboard",
        optional: true,
        password: true,
      },
    ],
    entry: {
      url: "https://mcp.context7.com/mcp",
    },
  },
  {
    id: "fetch",
    title: "Fetch",
    summary: "Fetch and read web pages as markdown.",
    homepage: "https://github.com/modelcontextprotocol/servers/tree/main/src/fetch",
    requires: "uv (https://docs.astral.sh/uv/)",
    secrets: [],
    entry: {
      command: "uvx",
      args: ["mcp-server-fetch"],
    },
  },
  {
    id: "filesystem",
    title: "Filesystem",
    summary: "Read/write access to chosen directories.",
    homepage: "https://github.com/modelcontextprotocol/servers/tree/main/src/filesystem",
    requires: "npx",
    secrets: [],
    entry: {
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem"],
    },
    defaultArgs: ({ workspaceFolder }) => [workspaceFolder],
  },
  {
    id: "memory",
    title: "Memory",
    summary: "Persistent knowledge-graph memory between sessions.",
    homepage: "https://github.com/modelcontextprotocol/servers/tree/main/src/memory",
    requires: "npx",
    secrets: [
      {
        env: "MEMORY_FILE_PATH",
        label: "Memory storage file path (optional)",
        optional: true,
      },
    ],
    entry: {
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-memory"],
    },
  },
  {
    id: "sequential-thinking",
    title: "Sequential Thinking",
    summary: "Structured step-by-step reasoning scratchpad.",
    homepage:
      "https://github.com/modelcontextprotocol/servers/tree/main/src/sequentialthinking",
    requires: "npx",
    secrets: [],
    entry: {
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-sequential-thinking"],
    },
  },
  {
    id: "brave-search",
    title: "Brave Search",
    summary: "Web and local search via the Brave Search API.",
    homepage: "https://github.com/modelcontextprotocol/servers/tree/main/src/brave-search",
    requires: "npx",
    secrets: [
      {
        env: "BRAVE_API_KEY",
        label: "Brave Search API key",
        hint: "https://brave.com/search/api/",
        password: true,
      },
    ],
    entry: {
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-brave-search"],
      env: { BRAVE_API_KEY: ENV_REF("BRAVE_API_KEY") },
    },
  },
  {
    id: "mongodb",
    title: "MongoDB",
    summary: "Query and manage MongoDB databases and Atlas clusters.",
    homepage: "https://github.com/mongodb-js/mongodb-mcp-server",
    requires: "npx",
    secrets: [
      {
        env: "MDB_MCP_CONNECTION_STRING",
        label: "MongoDB connection string",
        hint: "mongodb+srv://user:pass@cluster/db",
        password: true,
      },
    ],
    entry: {
      command: "npx",
      args: ["-y", "mongodb-mcp-server"],
      env: { MDB_MCP_CONNECTION_STRING: ENV_REF("MDB_MCP_CONNECTION_STRING") },
    },
  },
  {
    id: "puppeteer",
    title: "Puppeteer",
    summary: "Browser automation and screenshots.",
    homepage: "https://github.com/modelcontextprotocol/servers/tree/main/src/puppeteer",
    requires: "npx",
    secrets: [],
    entry: {
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-puppeteer"],
    },
  },
  {
    id: "slack",
    title: "Slack",
    summary: "Read and post Slack messages.",
    homepage: "https://github.com/modelcontextprotocol/servers/tree/main/src/slack",
    requires: "npx",
    secrets: [
      {
        env: "SLACK_BOT_TOKEN",
        label: "Slack bot token (xoxb-…)",
        password: true,
      },
      {
        env: "SLACK_TEAM_ID",
        label: "Slack team/workspace ID (T…)",
      },
    ],
    entry: {
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-slack"],
      env: {
        SLACK_BOT_TOKEN: ENV_REF("SLACK_BOT_TOKEN"),
        SLACK_TEAM_ID: ENV_REF("SLACK_TEAM_ID"),
      },
    },
  },
];

export function knownMcpServer(query: string): KnownMcpServer | undefined {
  const needle = query.trim().toLowerCase();
  if (!needle) return undefined;
  const exact = KNOWN_MCP_SERVERS.find(
    (server) =>
      server.id === needle || server.title.toLowerCase() === needle,
  );
  if (exact) return exact;
  const partial = KNOWN_MCP_SERVERS.filter(
    (server) => server.id.includes(needle) || server.title.toLowerCase().includes(needle),
  );
  return partial.length === 1 ? partial[0] : undefined;
}

function assignInput(entry: JsonObject, field: KnownMcpServerSecret, value: string): void {
  if (field.target === "bearer") {
    entry.auth = { kind: "bearer", token: value };
    return;
  }
  if (field.target === "auth.clientId" || field.target === "auth.clientSecret") {
    const key = field.target.slice("auth.".length);
    entry.auth = { kind: "oauth", ...entry.auth as JsonObject, [key]: value };
    return;
  }
  entry.env = { ...entry.env as JsonObject, [field.env]: value };
}

function catalogEntry(server: KnownMcpServer, workspaceFolder: string): JsonObject {
  const entry = structuredClone(server.entry);
  if (!server.defaultArgs) return entry;
  const args = Array.isArray(entry.args) ? entry.args : [];
  return { ...entry, args: [...args, ...server.defaultArgs({ workspaceFolder })] };
}

export function planKnownMcpInstall(
  server: KnownMcpServer,
  options: {
    readonly env?: Readonly<Record<string, string | undefined>> | undefined;
    readonly secrets?: Readonly<Record<string, string>> | undefined;
    readonly workspaceFolder?: string | undefined;
    readonly access?: KnownMcpAccessLevel | undefined;
  } = {},
): KnownMcpInstallPlan {
  const env = options.env ?? process.env;
  const entry = catalogEntry(server, options.workspaceFolder ?? process.cwd());
  if (options.access) entry.auth = { ...entry.auth as JsonObject, scopes: [...options.access.scopes] };
  const missingSecrets: KnownMcpServerSecret[] = [];
  const adoptedEnvRefs: string[] = [];
  for (const secret of server.secrets) {
    const provided = options.secrets?.[secret.env];
    if (env[secret.env]) {
      adoptedEnvRefs.push(secret.env);
      assignInput(entry, secret, ENV_REF(secret.env));
      continue;
    }
    if (provided) assignInput(entry, secret, provided);
    else if (!secret.optional) missingSecrets.push(secret);
  }
  return { server, entry, missingSecrets, adoptedEnvRefs };
}
