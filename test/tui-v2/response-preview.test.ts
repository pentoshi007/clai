import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { findBunExecutable } from "../../src/os/bun-runtime.js";
import { fitsInlineResponse, responseChunks, responseEdges, responseSearchExcerpt } from "../../src/tui-v2/components/transcript/response-preview.js";
import { findMatches } from "../../src/ui-core/state/transcript-search.js";
import { hydrateSessionVisual } from "../../src/ui-core/state/transcript-hydrate.js";

it("bounds the work before markdown parsing by line count, line length and total source size", () => {
  const rows = "—\n".repeat(1023) + "end";
  const line = "x".repeat(8192);
  const body = ("x".repeat(4095) + "\n").repeat(8);
  expect(fitsInlineResponse("**short**\n\nanswer")).toBe(true);
  expect(fitsInlineResponse(rows)).toBe(true);
  expect(fitsInlineResponse(rows + "\nend")).toBe(false);
  expect(fitsInlineResponse(line)).toBe(true);
  expect(fitsInlineResponse(line + "x")).toBe(false);
  expect(fitsInlineResponse(line + "x\nend")).toBe(false);
  expect(fitsInlineResponse(body)).toBe(true);
  expect(fitsInlineResponse(body + "x")).toBe(false);
});

it("keeps bounded, display-safe edges without breaking surrogate pairs", () => {
  const manyLines = "BEGIN\r\n\u001b[31m" + "—\r\n\r\n".repeat(15500) + "END\n";
  const { head, tail } = responseEdges(manyLines);
  expect(head).toMatch(/^BEGIN\n—/);
  expect(tail).toMatch(/END$/);
  expect(head.split("\n").length).toBeLessThanOrEqual(5);
  expect(tail.split("\n").length).toBeLessThanOrEqual(5);
  const edge = "x".repeat(383);
  expect(responseEdges(`${edge}🧪${"a".repeat(33000)}🧪${edge}`)).toEqual({ head: edge, tail: edge });
});

it("splits a full response into bounded display chunks without losing text or surrogate pairs", () => {
  const lines = Array.from({ length: 1_000 }, (_, index) => `line ${index}`);
  const tall = lines.join("\r\n");
  const chunks = responseChunks(tall);
  expect(chunks.length).toBeGreaterThan(1);
  expect(chunks.every(chunk => chunk.split("\n").length <= 200 && chunk.length <= 16_384)).toBe(true);
  expect(chunks.join("\n")).toBe(lines.join("\n"));
  const wide = `${"a".repeat(16_383)}🧪${"b".repeat(20_000)}\nend`;
  const pieces = responseChunks(wide);
  expect(pieces.every(chunk => chunk.length <= 16_384)).toBe(true);
  expect(pieces.join("").replace(/\n/g, "")).toBe(wide.replace(/\n/g, ""));
  expect(pieces.join("")).toContain("🧪");
  expect(responseChunks("\u001b[31mred\u001b[0m")).toEqual(["red"]);
});

it("limits the search excerpt to the chosen occurrence even among adjacent hits", () => {
  const text = "x\n".repeat(900) + "left hit A hit B hit right\n" + "y\n".repeat(900);
  const { state } = hydrateSessionVisual([{ kind: "assistant", id: "answer", text, done: true, streaming: false }], []);
  const matches = findMatches(state, "hit");
  expect(responseSearchExcerpt(text, matches, 1)).toBe(" A hit B");
  expect(responseSearchExcerpt(text, matches, 2)).toContain(" B hit right");
});

const bun = findBunExecutable();
it.skipIf(!bun)("keeps large replies reachable while streaming and after restoring a long OpenTUI session", () => {
  const result = spawnSync(bun!, ["run", fileURLToPath(new URL("./response-preview.native.ts", import.meta.url))], {
    env: { ...process.env, CLAI_OFFLINE: "1", CLAI_NO_UPDATE_CHECK: "1" },
    encoding: "utf8", timeout: 30_000,
  });
  expect(result.error, result.stderr).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("Native response preview passed");
}, 35_000);
