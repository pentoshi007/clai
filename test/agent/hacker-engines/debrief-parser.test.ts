import { describe, expect, it } from "vitest";
import { parseDebrief } from "../../../src/agent/subagents/hacker-engines/debrief-parser.js";

describe("debrief parser", () => {
  it("parses JSON blocks and bullet lists", () => {
    const json = [
      "## Debrief",
      "FALSIFIED_CLAIMS:",
      '[{"claim":"SQLi on /x","evidence":"ex-1","exchangeIds":["ex-1"],"observation_scope":{"host":"api.test","path":"/x","method":"POST","principal":"user","mode":"json","untestedDimensions":["xml"]}}]',
      "OBSERVED_DELTAS:",
      '[{"delta":"status changed","field":"status","exchangeIds":["ex-2"]}]',
      "ADJACENT_PIVOTS:",
      '[{"pivot":"try admin host","reason":"same auth","exchangeIds":["ex-2"]}]',
      "SPINOFF_SURFACES:",
      "- admin.test",
      "CREATED_FILES:",
      "- runs/child/notes.md",
    ].join("\n");
    const parsed = parseDebrief(json);
    expect(parsed.falsifiedClaims).toHaveLength(1);
    expect(parsed.falsifiedClaims[0]?.observationScope?.host).toBe("api.test");
    expect(parsed.observedDeltas[0]?.field).toBe("status");
    expect(parsed.adjacentPivots[0]?.pivot).toBe("try admin host");
    expect(parsed.spinoffSurfaces).toEqual(["admin.test"]);
    expect(parsed.createdFiles).toEqual(["runs/child/notes.md"]);
    expect(parsed.unscopedNegatives).toEqual([]);
  });

  it("flags unscoped negatives and redacts secrets", () => {
    const text = [
      "FALSIFIED_CLAIMS:",
      "- claim: no auth bypass with Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig | evidence: | exchangeIds: ex-1",
      "OBSERVED_DELTAS: []",
      "ADJACENT_PIVOTS: []",
      "SPINOFF_SURFACES: []",
      "CREATED_FILES: []",
    ].join("\n");
    const parsed = parseDebrief(text);
    expect(parsed.falsifiedClaims).toHaveLength(1);
    expect(parsed.falsifiedClaims[0]?.claim).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(parsed.unscopedNegatives).toHaveLength(1);
  });

  it("handles empty and malformed blocks safely", () => {
    expect(parseDebrief("").falsifiedClaims).toEqual([]);
    const malformed = parseDebrief("FALSIFIED_CLAIMS: [not json\nOBSERVED_DELTAS: {broken");
    expect(malformed.falsifiedClaims).toEqual([]);
    expect(malformed.observedDeltas).toEqual([]);
  });

  it("caps item counts", () => {
    const items = Array.from({ length: 80 }, (_, index) => `- claim ${index}`).join("\n");
    const parsed = parseDebrief(`FALSIFIED_CLAIMS:\n${items}`);
    expect(parsed.falsifiedClaims).toHaveLength(64);
    expect(parsed.excludedEntries).toBe(16);
  });
});
