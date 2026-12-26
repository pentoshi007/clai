import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act, createElement, createRef } from "react";
import type { BoxRenderable, TextareaRenderable } from "@opentui/core";
import { testRender } from "@opentui/react/test-utils";
import { createTurnOutcome } from "../../src/agent/turn-outcome.js";
import { createCompositionRoot, type AppServices } from "../../src/ui-core/bootstrap/composition-root.js";
import { detectCapabilities } from "../../src/ui-core/bootstrap/capabilities.js";
import { ServicesProvider } from "../../src/ui-core/react/providers.js";
import { themeFor } from "../../src/ui-core/rendering/theme.js";
import { StatusLine } from "../../src/tui-v2/components/status/status-line.js";
import { CONTEXT_EDIT_ICON } from "../../src/ui-core/rendering/context-limit.js";
import { ComposerInputBox } from "../../src/tui-v2/components/composer/composer-input-box.js";
import { publishTranscriptScrollMetrics } from "../../src/tui-v2/components/transcript/transcript-scroll-port.js";
import "./offline-free-catalog.js";

const tokenCount = String.raw`\d+(?:\.\d+)?[kM]?`;
const contextPattern = new RegExp(`${CONTEXT_EDIT_ICON} ${tokenCount}(?:/${tokenCount})?\\s*$`);

async function mountStatus(services: AppServices, width: number, planVisible: boolean) {
  const theme = themeFor("dark");
  const composerRef = createRef<BoxRenderable>();
  const noop = (): void => {};
  const children = createElement("box", {
    style: { width, flexDirection: "column" },
  }, createElement(ComposerInputBox, {
    theme,
    boxRef: composerRef,
    editorRef: createRef<TextareaRenderable>(),
    focused: false,
    placeholder: "",
    width,
    boxHeight: 3,
    metaShown: "",
    chromeFg: theme.inputBorder,
    keyBindings: undefined as never,
    onMouseDown: noop,
    onMouseScroll: noop,
    onSubmit: noop,
    onContentChange: noop,
    onCursorChange: noop,
    onKeyDown: noop,
  }), createElement(StatusLine, {
    session: services.session,
    theme,
    activity: "checking status spacing",
    width,
    hasActivePlan: true,
    planVisible,
  }));
  const setup = await testRender(createElement(ServicesProvider, { services, children }), {
    width, height: 5, useThread: false, useMouse: true,
  });
  const settle = async (action: () => unknown = () => undefined): Promise<void> => {
    await act(async () => { await action(); });
    await act(async () => { await setup.flush(); });
  };
  const branchMounted = async (): Promise<void> => {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      if (setup.renderer.root.findDescendantById("status-git-branch")) return;
      await settle(() => new Promise((resolve) => setTimeout(resolve, 25)));
    }
    throw new Error("status-git-branch never mounted");
  };
  return { setup, composerRef, settle, branchMounted, planVisible, width };
}

function assertSpacing(
  view: Awaited<ReturnType<typeof mountStatus>>,
  queued = true,
  expectIdentity = true,
): void {
  const { setup, composerRef, planVisible, width } = view;
  const composer = composerRef.current;
  assert.ok(composer, "the composer is mounted");
  const row = setup.captureCharFrame().split("\n")[composer.y + composer.height]!;
  assert.doesNotMatch(row, /AGENT/, `the mode badge lives in the composer: ${row}`);
  if (planVisible) assert.equal(setup.renderer.root.findDescendantById("status-tasks-toggle"), undefined, row);
  assert.doesNotMatch(row, /\bctx\b/);
  const context = contextPattern.exec(row);
  assert.ok(context, row);
  assert.equal(context.index + context[0].trimEnd().length, composer.x + composer.width, `context stays aligned with the composer border: ${row}`);
  const rate = "-- tps · ";
  assert.equal(row.slice(context.index - rate.length, context.index), rate, row);
  const beforeMetrics = row.slice(0, context.index - rate.length);
  const branchStart = beforeMetrics.indexOf("\ue0a0");
  const beforeBranch = beforeMetrics.slice(0, Math.max(0, branchStart));
  const identityMatch = beforeMetrics.match(/(?:\*|●) (?:Developer|DEV)\b/);
  const identityAt = identityMatch?.index ?? -1;
  const hasSegments = identityAt >= 0
    ? !beforeMetrics.slice(0, identityAt).includes("\ue0a0")
    : /│|ctrl\+|queued|esc/.test(beforeBranch) || /^\s*\d+q/.test(beforeBranch);
  const locationLeads = branchStart >= 0 && !hasSegments;
  const pillsMatch = beforeMetrics.match(/(?:\*|●) (?:Developer|DEV) {2,}(?:○|o) (?:Hacker|HACK)/);
  const assertCenteredPills = (): void => {
    assert.ok(pillsMatch, `identity pills keep a gap: ${row}`);
    const pillsStart = pillsMatch.index!;
    const pillsEnd = pillsStart + pillsMatch[0].length;
    const leftEnd = beforeMetrics.slice(0, pillsStart).trimEnd().length;
    const afterPills = beforeMetrics.slice(pillsEnd);
    const rightOffset = afterPills.search(/\S/);
    const rightStart = rightOffset >= 0 ? pillsEnd + rightOffset : beforeMetrics.length;
    const leftGap = pillsStart - leftEnd;
    const rightGap = rightStart - pillsEnd;
    assert.ok(
      Math.abs(leftGap - rightGap) <= 1,
      `identity pills must be centered in the remaining space (left=${leftGap}, right=${rightGap}): ${row}`,
    );
  };
  if (locationLeads) {
    assert.match(row.slice(composer.x, composer.x + 1), /^\S/, `an idle footer leads with the location flush left under the prompt mark: ${row}`);
    if (expectIdentity) {
      assert.ok(identityAt >= 0, `a fresh idle footer shows the identity switcher after location: ${row}`);
      assert.ok(branchStart >= 0 && branchStart < identityAt, `location precedes the identity switcher: ${row}`);
      assertCenteredPills();
    }
  } else if (identityAt >= 0) {
    assert.ok(branchStart < 0 || identityAt < branchStart, `identity switcher precedes location: ${row}`);
    assertCenteredPills();
    assert.match(beforeMetrics, /\S {3,}$/, `location and metrics have a gap: ${row}`);
  } else if (branchStart >= 0 && beforeMetrics.slice(branchStart + 1).trim() !== "") {
    assert.match(beforeMetrics, /\S {3,}$/, `location/branch and metrics have a three-column gap: ${row}`);
  }
  assert.equal(setup.renderer.root.findDescendantById("jump-to-latest"), undefined, `the status line never hosts the jump control: ${row}`);
  assert.doesNotMatch(row, /\[↓ (?:Latest|Jump to latest)\]/, row);
  if (queued && width >= 120) assert.match(row, /2(?: queued|q)/, row);
}

async function verify(width: number, planVisible: boolean): Promise<void> {
  let finish: (() => void) | undefined;
  let active: Promise<void> | undefined;
  const services = createCompositionRoot({
    noHistory: true,
    capabilities: detectCapabilities({ env: { LANG: "en_US.UTF-8" }, stdoutIsTTY: true, stdinIsTTY: true, columns: width, rows: 5 }),
    agent: {
      async runTurn(_request, handlers) {
        await new Promise<void>(resolve => {
          finish = resolve;
          handlers.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return createTurnOutcome({ status: "succeeded", answer: "done", steps: 0, remainingCriteria: [] });
      },
    },
    persistence: { async saveSession() {}, async loadPlan() { return undefined; }, async savePlan() {}, async deletePlan() {} },
  });
  services.session.enqueue("queued first");
  services.session.enqueue("queued second");
  const queued = services.session.getState().queued;
  const view = await mountStatus(services, width, planVisible);
  const { setup, settle, branchMounted } = view;
  try {
    await settle();
    await branchMounted();
    await settle();
    const composer = view.composerRef.current!;
    const idleRow = setup.captureCharFrame().split("\n")[composer.y + composer.height]!;
    const idleIdentityAt = idleRow.search(/● (?:Developer|DEV)/);
    const idleBranchAt = idleRow.indexOf("\ue0a0");
    assert.ok(idleIdentityAt >= 0, `a fresh idle footer shows the identity switcher: ${idleRow}`);
    const idleHasSegments = width >= 48;
    if (idleHasSegments) {
      assert.ok(idleBranchAt < 0 || idleIdentityAt < idleBranchAt, `footer with hints puts the identity switcher before location: ${idleRow}`);
    } else {
      assert.ok(idleBranchAt < 0 || idleBranchAt < idleIdentityAt, `fresh idle footer puts location before the identity switcher: ${idleRow}`);
    }
    assertSpacing(view, false);
    await settle(() => publishTranscriptScrollMetrics({ linesAbove: 0, linesBelow: 240 }));
    assertSpacing(view);
    await settle(() => { active = services.session.submit("Keep the spacing test running"); });
    assert.equal(services.session.getState().running, true);
    const busyRow = setup.captureCharFrame().split("\n")[composer.y + composer.height]!;
    assert.doesNotMatch(busyRow, /● (?:Developer|DEV)/, `the identity switcher hides while running: ${busyRow}`);
    assertSpacing(view, true, false);
    assert.deepEqual(services.session.getState().queued, queued);
  } finally {
    await act(async () => {
      while (services.session.getState().queued.length) services.session.removeQueued(0);
      finish?.();
      await active;
      services.dispose();
      setup.renderer.destroy();
    });
    await setup.renderer.idle();
    publishTranscriptScrollMetrics({ linesAbove: 0, linesBelow: 0 });
  }
}

const originalCwd = process.cwd();
const root = mkdtempSync(join(tmpdir(), "clai-status-spacing-"));
try {
  execFileSync("git", ["init", "--quiet", "--initial-branch=main"], { cwd: root });
  execFileSync("git", [
    "-c", "user.name=clai test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgsign=false", "-c", `core.hooksPath=${join(root, "no-hooks")}`,
    "commit", "--quiet", "--allow-empty", "-m", "Status spacing fixture",
  ], { cwd: root });
  process.chdir(root);
  for (const branch of ["main", "regression/" + "long-branch-name-".repeat(8)]) {
    execFileSync("git", ["checkout", "--quiet", "-B", branch], { cwd: root });
    for (const width of [40, 52, 68, 80, 120, 160, 240]) {
      for (const planVisible of [false, true]) await verify(width, planVisible);
    }
  }
  console.log("Native status navigation passed: centered idle/busy controls with Tasks, queue and short/long branches at 40/52/68/80/120/160/240 columns");
} finally {
  process.chdir(originalCwd);
  rmSync(root, { recursive: true, force: true });
}
