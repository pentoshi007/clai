import { describe, expect, it } from "vitest";
import { stickyPromptBlock, stickyScrollDirection } from "../../../src/classic/feed/sticky-prompt.js";
import type { FeedBlock } from "../../../src/classic/feed/feed-blocks.js";
import type { TranscriptWindow } from "../../../src/classic/feed/transcript-window.js";

const blocks = [
  { key: "u1", kind: "user" }, { key: "a1", kind: "assistant" },
  { key: "u2", kind: "user" }, { key: "a2", kind: "assistant" },
] as unknown as FeedBlock[];

function windowAt(topKey: string, offset: number, scrollAbove = 10): TranscriptWindow {
  const block = blocks.find((entry) => entry.key === topKey)!;
  return { rows: [{ key: "r", line: "", block, lineIndex: 3 }], viewportRows: 1, offset, scrollAbove, totalRows: 40 } as unknown as TranscriptWindow;
}

describe("classic sticky prompt", () => {
  it("pins an earlier prompt whichever way the reader scrolls", () => {
    expect(stickyPromptBlock(windowAt("a1", 5), blocks, true)?.key).toBe("u1");
    expect(stickyPromptBlock(windowAt("a1", 5), blocks, false)?.key).toBe("u1");
  });

  it("pins the latest prompt only while scrolling up before the end", () => {
    expect(stickyPromptBlock(windowAt("a2", 5), blocks, true)?.key).toBe("u2");
    expect(stickyPromptBlock(windowAt("a2", 5), blocks, false)).toBeUndefined();
    expect(stickyPromptBlock(windowAt("a2", 0), blocks, true)).toBeUndefined();
  });

  it("reads direction from scroll movement, not content growth", () => {
    const start = { scrollAbove: 10, totalRows: 40, up: false, moves: 0 };
    expect(stickyScrollDirection(start, windowAt("a2", 5, 8)).up).toBe(true);
    expect(stickyScrollDirection({ ...start, up: true }, windowAt("a2", 5, 12)).up).toBe(false);
    expect(stickyScrollDirection({ ...start, totalRows: 30, up: true }, windowAt("a2", 5, 14)).up).toBe(true);
  });
});

describe("sticky visibility", () => {
  it("shows while moving, dims after idle, then hides; hover pauses it", async () => {
    const { vi } = await import("vitest");
    const { createStickyVisibility } = await import("../../../src/ui-core/rendering/sticky-visibility.js");
    vi.useFakeTimers();
    try {
      const phases: string[] = [];
      const vis = createStickyVisibility((phase) => phases.push(phase), 1000, 200);
      vis.poke(); vis.poke(); vis.poke();
      expect(phases).toEqual(["shown"]);
      vi.advanceTimersByTime(999);
      vis.poke();
      vi.advanceTimersByTime(999);
      expect(vis.phase).toBe("shown");
      vi.advanceTimersByTime(1);
      expect(vis.phase).toBe("fading");
      vis.hold(true);
      expect(vis.phase).toBe("shown");
      vi.advanceTimersByTime(5000);
      expect(vis.phase).toBe("shown");
      vis.hold(false);
      vi.advanceTimersByTime(1200);
      expect(phases).toEqual(["shown", "fading", "shown", "fading", "hidden"]);
      vis.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
