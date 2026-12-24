import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpRuntime } from "../../src/mcp/runtime.js";
import type { McpToolDescriptor } from "../../src/mcp/types.js";

function descriptor(name: string, description: string, field: string, type = "string"): McpToolDescriptor {
  return {
    name, description, annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object", required: [field], additionalProperties: false,
      properties: { [field]: { type, description: `Exact ${field} for the requested ${name} record. Do not approximate identifiers.` } },
    },
  };
}

const entities = ["invoice", "parcel", "account", "refund", "order", "ticket", "inventory", "return", "warehouse", "payment", "supplier", "dispute"];
export const catalog = [
  ...entities.flatMap(entity => {
    const title = entity[0]!.toUpperCase() + entity.slice(1);
    return [
      descriptor(`get${title}History`, `Read the complete change history for one ${entity} record, including audit timestamps.`, `${entity}Id`),
      descriptor(`list${title}Notes`, `Find internal support notes about a single ${entity} record.`, `${entity}Id`),
      descriptor(`find${title}Owner`, `Look up the responsible team for this ${entity}.`, `${entity}Id`),
    ];
  }),
  descriptor("getParcelEta", "Delivery estimate and carrier arrival date for a shipment by tracking code.", "trackingCode"),
  descriptor("getChargebackEvidence", "Read evidence for a disputed card payment, by numeric case number.", "caseNumber", "integer"),
  descriptor("findAccountByEmail", "Resolve an email address to an account. Returns JSON {accountId: string, records: array}.", "email"),
  descriptor("getAccountBalance", "Read outstanding account balance. Use findAccountByEmail first and pass the returned accountId.", "accountId"),
];

export const scenarios = [
  { id: "shipment", prompt: "Check the delivery estimate for shipment with tracking code ZX-91.",
    steps: [{ name: "getParcelEta", field: "trackingCode", value: "ZX-91" }] },
  { id: "dispute", prompt: "Retrieve the chargeback evidence for card dispute case number 712.",
    steps: [{ name: "getChargebackEvidence", field: "caseNumber", value: 712 }] },
  { id: "balance", prompt: "Find the outstanding balance for ada@example.test. Resolve the email first, then use the returned account ID.",
    steps: [{ name: "findAccountByEmail", field: "email", value: "ada@example.test" },
      { name: "getAccountBalance", field: "accountId", value: "ac_6x9" }] },
];

export const queries = [
  ["shipment carrier arrival", "getParcelEta"], ["disputed card evidence", "getChargebackEvidence"],
  ["account balance outstanding", "getAccountBalance"], ["email to account id", "findAccountByEmail"],
  ["find warehouse owner", "findWarehouseOwner"], ["who is responsible for my invoice", "findInvoiceOwner"],
  ["supplier audit timestamps", "getSupplierHistory"], ["parcel support notes", "listParcelNotes"],
  ["get ticket history", "getTicketHistory"], ["inventory change history", "getInventoryHistory"],
  ["internal notes for the refund", "listRefundNotes"], ["read return history", "getReturnHistory"],
] as const;

function result(method: string, params: unknown) {
  if (method === "initialize") return { protocolVersion: "2025-06-18", capabilities: { tools: {} } };
  if (method === "tools/list") return { tools: catalog };
  if (params && typeof params === "object" && "name" in params && params.name === "findAccountByEmail") {
    const records = Array.from({ length: 64 }, (_, index) => ({ index, type: "unrelated account activity" }));
    return { structuredContent: { accountId: "ac_6x9", records } };
  }
  return { structuredContent: { value: 42 } };
}

export class BenchmarkRuntime extends McpRuntime {
  readonly attempts: { name: string; args: Record<string, unknown>; ok: boolean }[] = [];

  override async callTool(...params: Parameters<McpRuntime["callTool"]>) {
    const [name, args] = params;
    if (!name.startsWith("mcp.bench.")) throw Error("Non-fixture tool refused");
    const result = await super.callTool(...params);
    this.attempts.push({ name, args, ok: result.ok });
    return result;
  }
}

export async function withFixture<T>(run: (runtime: BenchmarkRuntime) => Promise<T>): Promise<T> {
  const home = await mkdtemp(join(tmpdir(), "clai-mcp-benchmark-"));
  const config = join(home, "fixture.json");
  const runtime = new BenchmarkRuntime({ managerOptions: {
    discovery: { workspaceFolder: home, homeDir: home, env: { CLAI_MCP_CONFIG: config } },
    transportFactory: () => ({
      kind: "stdio", start: async () => {}, close: async () => {}, notify: async () => {},
      sessionId: () => undefined, setProtocolVersion: () => {},
      request: async request => ({ jsonrpc: "2.0", id: request.id, result: result(request.method, request.params) }),
    }),
  } });
  try {
    await writeFile(config, JSON.stringify({ servers: { bench: { command: "fixture" } } }));
    await runtime.start();
    await runtime.selectServer("bench");
    if (runtime.toolNames().length !== catalog.length) throw Error("Unexpected benchmark catalog");
    return await run(runtime);
  } finally {
    await runtime.closeAll();
    await rm(home, { recursive: true, force: true });
  }
}
