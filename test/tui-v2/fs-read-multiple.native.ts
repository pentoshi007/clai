import assert from "node:assert/strict";
import { act, createElement } from "react";
import { testRender } from "@opentui/react/test-utils";
import { BoxRenderable, RGBA, type Renderable } from "@opentui/core";
import { ToolCard } from "../../src/tui-v2/components/transcript/tool-card.js";
import { TerminalDimensionsContext } from "../../src/tui-v2/hooks/terminal-dimensions.js";
import { createCompositionRoot } from "../../src/ui-core/bootstrap/composition-root.js";
import { detectCapabilities } from "../../src/ui-core/bootstrap/capabilities.js";
import { ServicesProvider } from "../../src/ui-core/react/providers.js";
import { themeFor } from "../../src/ui-core/rendering/theme.js";
import { asToolCallId, asTurnId } from "../../src/app/events/app-event.js";
import { formatToolArgs } from "../../src/agent/tool-call-parser.js";
import { formatFsReadSection } from "../../src/tools/fs/read-sections.js";
import type { ToolItem } from "../../src/ui-core/state/transcript-types.js";

const descendants = (node: Renderable): Renderable[] => [node, ...node.getChildren().flatMap(descendants)];

for (const [width, cardWidth] of [[120, 116], [80, 76], [40, 38], [120, 40]] as const) {
  for (const mode of ["single", "multiple", "batch"] as const) {
    const services = createCompositionRoot({
      noHistory: true,
      persistence: { async saveSession() {}, async loadPlan() { return undefined; }, async savePlan() {}, async deletePlan() {} },
      capabilities: detectCapabilities({ env: { COLORTERM: "truecolor" }, stdoutIsTTY: true, stdinIsTTY: true, columns: width, rows: 40 }),
    });
    const pathBudget = cardWidth - 4 - "file 1/6: ✓ ".length;
    const files = Array.from({ length: mode === "single" ? 1 : 6 }, (_, index) => ({
      path: mode === "single" || index === 2 ? `src/${"long-directory/".repeat(12)}file-${index + 1}.ts`
        : index === 3 ? `src/${"目录/".repeat(30)}file-4.ts`
          : index < 2 ? `src/${"a".repeat(pathBudget - 13 + index)}file-${index + 1}.ts`
            : index === 4 ? `src/has space/file-5.ts` : `src/file-${index + 1}.ts`,
      ...(index === 2 ? { pattern: "export", context: 1 }
        : index === 4 ? { pattern: "long_symbol_".repeat(200), context: 2 }
          : { offset: index + 1, limit: 8 }),
    }));
    const output = files.map((file, index) => formatFsReadSection({
      index: index + 1, total: files.length, path: file.path, ok: index !== 2,
      body: index === 2 ? "ENOENT: missing file" : `# fs.read path=/repo/${file.path} lines=1-8 of 100 bytes=900\nPRIVATE_FILE_BODY\n# hasMore=true`,
    })).join("\n\n");
    const args = mode === "single" ? files[0]! : { files };
    const item: ToolItem = {
      id: "read-card", sequence: 1, turnId: asTurnId("turn-1"), timestamp: 0, kind: "tool", toolCallId: asToolCallId("call-read"),
      name: mode === "batch" ? "tool.batch" : "fs.read", argsDisplay: mode === "batch" ? "1 call: fs.read" : formatToolArgs({ name: "fs.read", args }),
      status: mode === "single" ? "ok" : "failed", exitCode: mode === "single" ? 0 : 1,
      summary: undefined, artifactPath: undefined, reason: undefined, outputBytes: output.length, fileChanges: undefined,
    };
    services.session.spool.replace(item.toolCallId, mode === "batch" ? `── #1 fs.read [fail exit=1]\n${output}` : output);
    const setup = await testRender(createElement(ServicesProvider, {
      services,
      children: createElement(TerminalDimensionsContext.Provider, {
        value: { width, height: 40 },
        children: createElement("box", {
          style: { width: cardWidth, flexDirection: "column" },
          children: createElement(ToolCard, {
            item, theme: themeFor(services.capabilities.themeHint), spool: services.session.spool,
            expanded: false, services, onToggle() {}, contentWidth: cardWidth,
          }),
        }),
      }),
    }), { width, height: 40, useThread: false, useMouse: true });
    try {
      await act(async () => { await setup.flush(); });
      const frame = setup.captureCharFrame();
      const rows = frame.split("\n");
      const color = RGBA.fromHex(themeFor(services.capabilities.themeHint).foreground).toInts();
      const spans = setup.captureSpans().lines.flatMap((line) => line.spans);
      const pathTokens = mode === "single" ? ["file-1.ts"] : ["file-5.ts", "file-6.ts"];
      if (mode !== "single" && cardWidth >= 50) pathTokens.push("src/has space");
      for (const token of pathTokens) {
        const span = spans.find((entry) => entry.text.includes(token));
        assert.ok(span, frame);
        assert.deepEqual(span.fg.toInts(), color, `${mode}: ${token} should use the foreground color`);
      }
      const readHeading = rows.find((row) => /\bExplored\b/.test(row));
      assert.ok(readHeading, frame);
      assert.doesNotMatch(readHeading, /\bfs\.read\b/);
      if (mode === "batch") {
        const batchHeading = rows.find((row) => /\bTools\b/.test(row));
        assert.ok(batchHeading, frame);
        assert.doesNotMatch(batchHeading, /\btool\.batch\b/);
      }
      for (let index = 0; index < files.length; index += 1) assert.ok(frame.includes(`file-${index + 1}.ts`), frame);
      if (mode !== "batch") assert.doesNotMatch(frame, /\boptions:|\b(?:offset|limit|pattern|context|lines)=/);
      if (mode === "single") {
        assert.match(frame, /file: src\/.*….*file-1.ts/);
      } else {
        assert.match(frame, /file 6\/6/);
        assert.ok(frame.includes("✗"), frame);
        assert.ok(frame.includes("✓"), frame);
        if (mode === "multiple") {
          assert.ok(frame.includes(files[0]!.path), `path that fits was clipped\n${frame}`);
          assert.ok(!frame.includes(files[1]!.path), `overflowing path was not clipped\n${frame}`);
        }
      }
      assert.ok(!frame.includes("PRIVATE_FILE_BODY"), frame);
      assert.ok(!frame.includes('"files"'), frame);
      const card = setup.renderer.root.findDescendantById(item.id);
      assert.ok(card && card.height < 32, `unbounded read card at ${width} columns`);
      const buffer = setup.renderer.currentRenderBuffer;
      for (const box of descendants(card).filter((node) => node instanceof BoxRenderable && node.border)) {
        for (let y = box.y + 1; y < box.y + box.height - 1; y += 1) {
          const at = (x: number) => buffer.buffers.char[y * buffer.width + x];
          const context = `${mode}, terminal=${width}, card=${cardWidth}, row=${y}\n${frame}`;
          assert.equal(at(box.x), "│".codePointAt(0), `left border overwritten: ${context}`);
          assert.equal(at(box.x + box.width - 1), "│".codePointAt(0), `right border overwritten: ${context}`);
          assert.equal(at(box.x + box.width - 2), " ".codePointAt(0), `right padding overwritten: ${context}`);
        }
      }
      if (mode === "multiple" && width === 80) {
        await act(async () => {
          await setup.mockMouse.click(card.x + 2, card.y + 1);
          await setup.waitFor(() => services.overlay.getState().kind === "pager");
        });
        const pager = services.overlay.getState();
        assert.equal(pager.kind, "pager");
        assert.match(pager.body, /PRIVATE_FILE_BODY/);
        assert.match(pager.body, /ENOENT: missing file/);
      }
      assert.ok(setup.renderer.root.getChildren().length > 0);
    } finally {
      await act(async () => { services.dispose(); setup.renderer.destroy(); });
      await setup.renderer.idle();
    }
  }
}
console.log("Native fs.read passed: intact borders and padding for long, exact-fit and Unicode paths in single, multi-file and nested batch cards, including a narrow pane in a wide terminal");
