import assert from "node:assert/strict";
import { act, createElement } from "react";
import { RGBA } from "@opentui/core";
import { testRender } from "@opentui/react/test-utils";
import { CompactedRow } from "../../src/tui-v2/components/transcript/compacted-row.js";
import { TerminalDimensionsContext } from "../../src/tui-v2/hooks/terminal-dimensions.js";
import { createCompositionRoot } from "../../src/ui-core/bootstrap/composition-root.js";
import { detectCapabilities } from "../../src/ui-core/bootstrap/capabilities.js";
import { ServicesProvider } from "../../src/ui-core/react/providers.js";
import { themeFor } from "../../src/ui-core/rendering/theme.js";
import { asTurnId } from "../../src/app/events/app-event.js";
import { compactionTokenLabel, type CompactedItem } from "../../src/ui-core/state/transcript-types.js";

const SUMMARY = "Session goal: add pagination to the users endpoint.\nFiles touched: src/db/users.ts and src/routes/users.ts.\nFULL_SUMMARY_END";
const ERROR = "provider rejected compaction";

function compacted(overrides: Partial<CompactedItem>): CompactedItem {
  return {
    id: "compacted-c1", sequence: 1, turnId: asTurnId("turn-1"), timestamp: 1_700_000_000_000, kind: "compacted",
    summary: SUMMARY, beforeTokens: 226_009, afterTokens: 9_100, measurement: "estimated",
    streaming: false, error: undefined,
    ...overrides,
  };
}

const scenarios: readonly { label: string; item: CompactedItem; heading: string; tokens: string; bodyRows: number }[] = [
  { label: "replayed success", item: compacted({}), heading: "✦ Compacted context", tokens: "~226,009 → ~9,100 tokens", bodyRows: 3 },
  { label: "live streaming", item: compacted({ afterTokens: undefined, streaming: true }), heading: "✦ Compacted context …", tokens: "~226,009 tokens before", bodyRows: 3 },
  { label: "failed retention", item: compacted({ summary: "", afterTokens: undefined, error: ERROR }), heading: "✦ Compaction failed", tokens: "~226,009 tokens → original retained", bodyRows: 1 },
];

let checks = 0;
for (const scenario of scenarios) {
  for (const expanded of [false, true]) {
    for (const width of [120, 80, 40]) {
      const services = createCompositionRoot({
        noHistory: true,
        persistence: { async saveSession() {}, async loadPlan() { return undefined; }, async savePlan() {}, async deletePlan() {} },
        capabilities: detectCapabilities({ env: { COLORTERM: "truecolor" }, stdoutIsTTY: true, stdinIsTTY: true, columns: width, rows: 30 }),
      });
      const theme = themeFor(services.capabilities.themeHint);
      const setup = await testRender(createElement(ServicesProvider, {
        services,
        children: createElement(TerminalDimensionsContext.Provider, {
          value: { width, height: 30 },
          children: createElement(CompactedRow, {
            item: scenario.item, theme, services,
            contentWidth: width - 4, expanded,
          }),
        }),
      }), { width, height: 30, useThread: false, useMouse: true });
      const context = `${scenario.label} expanded=${expanded} width=${width}`;
      try {
        await act(async () => { await setup.flush(); });
        const frame = setup.captureCharFrame();
        const corners = setup.captureSpans().lines.flatMap(line => line.spans).filter(span => /[╭╰]/u.test(span.text));
        const aqua = RGBA.fromHex(theme.aqua).toInts();
        for (const corner of corners) assert.deepEqual(corner.bg.toInts(), RGBA.fromHex(theme.background.hex).toInts(), context);
        assert.deepEqual(corners.map(corner => corner.fg.toInts()), [aqua, aqua], context);
        const flat = frame.replace(/[│╭╰]/g, " ").replace(/\s+/g, " ");
        assert.ok(flat.includes(scenario.heading), `${context}\n${frame}`);
        if (width >= 80) {
          assert.ok(flat.includes(scenario.tokens), `${context}\n${frame}`);
        } else {
          for (const word of [scenario.tokens.split(" ")[0]!, scenario.tokens.split(" ").at(-1)!]) {
            assert.ok(flat.includes(word), `${context}\n${frame}`);
          }
        }
        assert.ok(!frame.includes(" memory "), context);
        assert.ok(!frame.includes("click for current memory"), context);
        assert.ok(!frame.includes("no compacted memory was applied"), context);
        assert.ok(!frame.includes("ctrl+O to open full memory"), context);
        if (!scenario.item.error) assert.ok(flat.includes("Session goal"), `${context}\n${frame}`);
        if (width >= 80 || expanded) assert.equal(flat.includes("FULL_SUMMARY_END"), !scenario.item.error, `${context}\n${frame}`);
        assert.equal(flat.includes(ERROR), Boolean(scenario.item.error), `${context}\n${frame}`);
        const rows = frame.split("\n").filter((row) => row.trim().length > 0);
        const borders = rows.filter((row) => row.startsWith("╭") || row.startsWith("╰"));
        assert.equal(borders.length, 2, `${context}\n${frame}`);
        const content = rows.slice(rows.indexOf(borders[0]!), rows.indexOf(borders[1]!) + 1).slice(1, -1);
        if (width === 40) {
          assert.ok(content.length >= 2, `${context}\n${frame}`);
          if (expanded) assert.ok(content.length > 2, `${context}\n${frame}`);
        } else {
          assert.equal(content.length, 2 + scenario.bodyRows, `${context}\n${frame}`);
        }
        const headingRow = rows.indexOf(borders[0]!) + 1;
        await act(async () => { await setup.mockMouse.click(width - 6, headingRow); await setup.flush(); });
        const pager = services.overlay.getState();
        assert.equal(pager.kind, "pager", context);
        const title = pager.kind === "pager" ? pager.title : "";
        assert.ok(scenario.item.streaming ? title.includes("streaming") : title.includes(compactionTokenLabel(scenario.item)), context);
        const body = pager.kind === "pager" ? (pager.source ? await pager.source.readAll() : pager.body) : "";
        assert.ok(body.includes(scenario.item.error ? ERROR : "FULL_SUMMARY_END"), `${context}\n${body}`);
        checks += 1;
      } finally {
        await act(async () => { services.dispose(); setup.renderer.destroy(); });
        await setup.renderer.idle();
      }
    }
  }
}
console.log(`Native compacted cards passed: ${checks} live/replay/failure frames with inline previews, truthful headers and full pager access`);
