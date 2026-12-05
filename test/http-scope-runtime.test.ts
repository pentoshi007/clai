import { createServer, type RequestListener } from "node:http";
import { once } from "node:events";
import { lookup } from "node:dns/promises";
import { expect, it, vi } from "vitest";
import { buildEngagementRunOptions } from "../src/agent/turn/tool-execution/run-setup.js";
import { engagementActionForToolCall } from "../src/safety/engagement-policy.js";
import { runToolCall } from "../src/tools/registry.js";

vi.mock("node:dns/promises", () => ({ lookup: vi.fn() }));

async function listen(handler: RequestListener) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP address");
  return {
    port: address.port,
    async close() {
      server.close();
      await once(server, "close");
    },
  };
}

it("uses the checked DNS address on the wire and does not contact a denied redirect port", async () => {
  const requests: string[] = [];
  const denied = await listen((req, res) => {
    requests.push(`unexpected ${req.url}`);
    res.end();
  });
  const allowed = await listen((req, res) => {
    requests.push(`${req.headers.host}${req.url}`);
    res.writeHead(302, { location: `http://scope-fixture.invalid:${denied.port}/next` });
    res.end("redirect");
  });
  vi.mocked(lookup).mockResolvedValueOnce([{ address: "127.0.0.1", family: 4 }]);
  const call = { name: "http.fetch", args: { url: `http://scope-fixture.invalid:${allowed.port}/start` } };
  const options = buildEngagementRunOptions({
    scope: { authorizedTargets: ["=scope-fixture.invalid", "127.0.0.1"], allowedPorts: [allowed.port] },
    action: engagementActionForToolCall(call),
    normalizedTarget: undefined,
    graph: undefined,
    record: undefined,
    audit: async () => undefined,
  });
  try {
    expect(await runToolCall(call, options)).toMatchObject({ ok: false, output: expect.stringMatching(/OUT_OF_SCOPE.*port/) });
    expect(requests).toEqual([`scope-fixture.invalid:${allowed.port}/start`]);
    expect(lookup).toHaveBeenCalledTimes(1);
  } finally {
    await Promise.all([allowed.close(), denied.close()]);
  }
});
