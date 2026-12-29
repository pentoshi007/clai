import assert from "node:assert/strict";
import { act, createElement } from "react";
import { testRender } from "@opentui/react/test-utils";
import { ToolCard } from "../../src/tui-v2/components/transcript/tool-card.js";
import { TerminalDimensionsContext } from "../../src/tui-v2/hooks/terminal-dimensions.js";
import { createCompositionRoot } from "../../src/ui-core/bootstrap/composition-root.js";
import { detectCapabilities } from "../../src/ui-core/bootstrap/capabilities.js";
import { ServicesProvider } from "../../src/ui-core/react/providers.js";
import { themeFor } from "../../src/ui-core/rendering/theme.js";
import { asToolCallId, asTurnId } from "../../src/app/events/app-event.js";
import type { ToolItem } from "../../src/ui-core/state/transcript-types.js";

const cases = [
  {
    name: "shell.exec",
    title: "Started",
    argsDisplay: "npm run test:deterministic",
    body: [
      "OS process launch confirmed: id=deadbeef (canonical job ID) pid=9911",
      "Name: Regression suite",
      "Command: npm run test:deterministic",
      "Artifact: /tmp/det.log",
      "Responder owns completion tracking for this self-completing job.",
    ].join("\n"),
    expected: ["Started", "job: deadbeef · responder job · running", "name: Regression suite", "pid: 9911"],
  },
  {
    name: "shell.exec",
    title: "Moved",
    argsDisplay: "npm run build",
    body: [
      "Command did not finish within 1000 ms in the foreground. Running command moved to Responder without restarting: id=f00dbabe (canonical job ID) pid=777",
      "Name: Build checks",
      "Command: npm run build",
      "Artifact: /tmp/build.log",
      "Responder owns completion tracking for this self-completing job.",
    ].join("\n"),
    expected: ["Moved", "job: f00dbabe · responder job · running", "name: Build checks", "pid: 777", "note: timed out after 1000 ms"],
  },
  {
    name: "shell.stop",
    title: "Stopped job",
    argsDisplay: "f00dbabe",
    body: 'Job "f00dbabe" stopped and termination verified (SIGTERM).',
    expected: ["Stopped job", "job: f00dbabe · stopped · SIGTERM"],
  },
];

for (const testCase of cases) {
  for (const width of [120, 80, 44]) {
    const services = createCompositionRoot({
      noHistory: true,
      persistence: { async saveSession() {}, async loadPlan() { return undefined; }, async savePlan() {}, async deletePlan() {} },
      capabilities: detectCapabilities({ env: { COLORTERM: "truecolor" }, stdoutIsTTY: true, stdinIsTTY: true, columns: width, rows: 30 }),
    });
    const item: ToolItem = {
      id: "job-card", sequence: 1, turnId: asTurnId("turn-1"), timestamp: Date.now(), kind: "tool", toolCallId: asToolCallId("call-job"),
      name: testCase.name, argsDisplay: testCase.argsDisplay, status: "ok", exitCode: undefined, summary: undefined,
      artifactPath: undefined, reason: undefined, outputBytes: testCase.body.length, fileChanges: undefined,
    };
    services.session.spool.replace(item.toolCallId, testCase.body);
    const setup = await testRender(createElement(ServicesProvider, {
      services,
      children: createElement(TerminalDimensionsContext.Provider, {
        value: { width, height: 30 },
        children: createElement(ToolCard, {
          item, theme: themeFor(services.capabilities.themeHint), spool: services.session.spool,
          expanded: false, services, onToggle() {}, contentWidth: width - 4,
        }),
      }),
    }), { width, height: 30, useThread: false, useMouse: true });
    try {
      await act(async () => { await setup.flush(); });
      const frame = setup.captureCharFrame();
      assert.ok(!frame.includes("Shell"), frame);
      assert.ok(!frame.includes("Artifact:"), frame);
      assert.ok(!frame.includes("completion tracking"), frame);
      for (const expected of testCase.expected) {
        assert.ok(frame.includes(width >= 50 ? expected : expected.slice(0, 20)), `${testCase.title} width=${width}\n${frame}`);
      }
      assert.ok(frame.includes("click to open pager"), frame);
      if (width === 80 && testCase.title === "Started") console.log(frame);
    } finally {
      await act(async () => { services.dispose(); setup.renderer.destroy(); });
      await setup.renderer.idle();
    }
  }
}
console.log("Native compact job cards passed");
