import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = fileURLToPath(new URL(".", import.meta.url));
const tuiV2Root = join(here, "..", "..", "src", "tui-v2");

/**
 * The renderer-independent core of the v2 UI (layout, actions, capabilities,
 * lifecycle, composition root, ui-selection, transcript/plan store/reducer)
 * must not import the renderer framework — only the shell (`app/**`), the
 * composer/transcript/picker/modal/pager/jobs/plan/overlay renderable
 * adapters, and the React store bindings may. This keeps the application/
 * controller/reducer logic testable under Node and swappable behind the same
 * ports if the adapter ever changes.
 */
const RENDERER_ALLOWED = new Set<string>([
  join(tuiV2Root, "hooks", "terminal-dimensions.tsx"),
  join(tuiV2Root, "app", "App.tsx"),
  join(tuiV2Root, "bootstrap", "start-tui-v2.ts"),
  join(tuiV2Root, "bootstrap", "runtime-view.ts"),
  join(tuiV2Root, "bootstrap", "complex-text-repaint.ts"),
  join(tuiV2Root, "bootstrap", "patch-opentui-text.ts"),
  join(tuiV2Root, "bootstrap", "patch-opentui-selection.ts"),
  join(tuiV2Root, "bootstrap", "patch-opentui-wheel.ts"),
  join(tuiV2Root, "bootstrap", "patch-opentui-frame-loop.ts"),
  join(tuiV2Root, "bootstrap", "native-probe.ts"),
  join(tuiV2Root, "components", "transcript", "use-native-selection-copy.ts"),
  join(tuiV2Root, "components", "transcript", "use-click-without-drag.ts"),
  join(tuiV2Root, "components", "toast", "toast-host.tsx"),
  join(tuiV2Root, "composer", "composer-editor.tsx"),
  join(tuiV2Root, "composer", "expand-paste.ts"),
  join(tuiV2Root, "composer", "composer-cursor.ts"),
  join(tuiV2Root, "composer", "use-draft-actions.ts"),
  join(tuiV2Root, "composer", "composer-highlight.ts"),
  join(tuiV2Root, "components", "composer", "paste-chip.tsx"),
  join(tuiV2Root, "components", "composer", "composer-input-box.tsx"),
  join(tuiV2Root, "rendering", "ansi-to-styled.ts"),
  join(tuiV2Root, "rendering", "terminal-color.ts"),
  join(tuiV2Root, "rendering", "styled-markdown.ts"),
  join(tuiV2Root, "components", "transcript", "user-message.tsx"),
  join(tuiV2Root, "components", "transcript", "sticky-prompt.tsx"),
  join(tuiV2Root, "components", "transcript", "assistant-message.tsx"),
  join(tuiV2Root, "components", "transcript", "response-body.tsx"),
  join(tuiV2Root, "components", "transcript", "table-cell-selection.ts"),
  join(tuiV2Root, "components", "transcript", "styled-text-block.ts"),
  join(tuiV2Root, "components", "transcript", "tool-output-branch.ts"),
  join(tuiV2Root, "components", "transcript", "thinking-block.tsx"),
  join(tuiV2Root, "components", "transcript", "tool-card.tsx"),
  join(tuiV2Root, "components", "transcript", "tool-status-ball.tsx"),
  join(tuiV2Root, "components", "transcript", "pending-arguments.tsx"),
  join(tuiV2Root, "components", "transcript", "file-diff-card.tsx"),
  join(tuiV2Root, "components", "transcript", "notice-row.tsx"),
  join(tuiV2Root, "components", "transcript", "compacted-row.tsx"),
  join(tuiV2Root, "components", "transcript", "transcript-row.tsx"),
  join(tuiV2Root, "components", "transcript", "search-bar.tsx"),
  join(tuiV2Root, "components", "transcript", "search-highlight.ts"),
  join(tuiV2Root, "components", "transcript", "transcript-view.tsx"),
  join(tuiV2Root, "components", "transcript", "transcript-anchor.ts"),
  join(tuiV2Root, "components", "transcript", "linkable-text.tsx"),
  join(tuiV2Root, "components", "transcript", "use-transcript-selection.ts"),
  join(tuiV2Root, "components", "transcript", "intro-card.tsx"),
  join(tuiV2Root, "components", "completion", "completion-menu.tsx"),
  join(tuiV2Root, "components", "status", "status-line.tsx"),
  join(tuiV2Root, "components", "status", "jump-to-latest.tsx"),
  join(tuiV2Root, "components", "status", "context-limit-chip.tsx"),
  join(tuiV2Root, "components", "status", "identity-switcher-chips.tsx"),
  join(tuiV2Root, "components", "queue", "queue-panel.tsx"),
  join(tuiV2Root, "components", "picker", "picker.tsx"),
  join(tuiV2Root, "components", "modal", "confirm-modal.tsx"),
  join(tuiV2Root, "components", "modal", "secret-modal.tsx"),
  join(tuiV2Root, "components", "modal", "text-editor-modal.tsx"),
  join(tuiV2Root, "components", "modal", "scope-modal.tsx"),
  join(tuiV2Root, "components", "modal", "keys-modal.tsx"),
  join(tuiV2Root, "components", "modal", "question-modal.tsx"),
  join(tuiV2Root, "components", "pager", "pager.tsx"),
  join(tuiV2Root, "components", "pager", "pager-line.tsx"),
  ...["pager-document.ts", "pager-find.ts", "pager-viewport.ts"].map(name => join(tuiV2Root, "components", "pager", name)),
  join(tuiV2Root, "components", "jobs", "jobs-panel.tsx"),
  join(tuiV2Root, "components", "agents", "agent-rail.tsx"),
  join(tuiV2Root, "components", "agents", "agent-info-panel.tsx"),
  join(tuiV2Root, "components", "goal", "goal-panel.tsx"),
  join(tuiV2Root, "components", "plan", "plan-view.tsx"),
  join(tuiV2Root, "components", "plan", "use-pane-presence.ts"),
  join(tuiV2Root, "components", "plan", "use-task-disclosure.ts"),
  join(tuiV2Root, "components", "overlay", "overlay-host.tsx"),
  join(tuiV2Root, "components", "transcript", "selectable-line.tsx"),
]);

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (/\.tsx?$/.test(entry)) out.push(full);
  }
  return out;
}

describe("src/tui-v2 architecture boundary", () => {
  const files = walk(tuiV2Root);

  it("finds the tui-v2 source tree", () => {
    expect(files.length).toBeGreaterThan(5);
  });

  it("keeps the renderer framework out of renderer-independent modules", () => {
    const offenders: string[] = [];
    for (const file of files) {
      if (RENDERER_ALLOWED.has(file)) continue;
      const src = readFileSync(file, "utf8");
      if (/from\s+["']@opentui\//.test(src) || /from\s+["']react["']/.test(src)) {
        offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("never imports the classic or noninteractive frontends", () => {
    const offenders = files.filter((file) =>
      /from\s+["'][^"']*\/(?:classic|noninteractive)\//.test(readFileSync(file, "utf8")),
    );
    expect(offenders).toEqual([]);
  });

  it("never writes raw terminal bytes from renderer-independent modules", () => {
    const offenders: string[] = [];
    for (const file of files) {
      if (RENDERER_ALLOWED.has(file)) continue;
      const src = readFileSync(file, "utf8");
      if (/process\.stdout\.write|process\.stdin\.setRawMode|process\.stdin\.write/.test(src))
        offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  it("seeds visible input modals from the shared initial value", () => {
    const modal = readFileSync(
      join(tuiV2Root, "components", "modal", "secret-modal.tsx"),
      "utf8",
    );
    expect(modal).toContain('buffer.insert(request.initialValue ?? "", 0)');
    expect(modal).toContain("export function createSecretDraft");
    expect(modal).toContain("revealed ? buffer.reveal() : buffer.masked()");
    const host = readFileSync(
      join(tuiV2Root, "components", "overlay", "overlay-host.tsx"),
      "utf8",
    );
    expect(host).toContain("createSecretDraft(state.request)");
    expect(host).toContain("draft={secretDraftRef.current!}");
  });
});
