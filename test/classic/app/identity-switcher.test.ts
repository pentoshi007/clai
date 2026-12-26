import { createElement } from "react";
import { render } from "ink-testing-library";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { updateConfig } from "../../../src/store/config.js";
import { ClassicApp } from "../../../src/classic/app/ClassicApp.js";
import { ServicesProvider } from "../../../src/ui-core/react/providers.js";
import { plainText } from "../../../src/classic/render/ansi-text.js";
import type { MouseEvent } from "../../../src/classic/input/key-event.js";
import { createHarness, type Harness } from "./harness.js";

let harness: Harness | undefined;
let view: ReturnType<typeof render> | undefined;

function mouse(x: number, y: number, overrides: Partial<MouseEvent> = {}): MouseEvent {
  return {
    x, y, button: "left", release: false, drag: false, scroll: undefined,
    ctrl: false, alt: false, shift: false, ...overrides,
  };
}

async function mount(columns = 120): Promise<Harness> {
  harness = createHarness({ columns, commands: true });
  view = render(createElement(ServicesProvider, {
    services: harness.services,
    children: createElement(ClassicApp, { wiring: harness.wiring }),
  }));
  await expect.poll(() => harness?.wiring.identitySwitcherHitRegions).toBeDefined();
  return harness;
}

function statusLine(): string {
  const frame = view!.lastFrame()!.split("\n");
  return plainText(frame.at(-1) ?? "");
}

beforeEach(() => {
  updateConfig({ disableKeychain: true, defaultIdentity: "developer" });
});

afterEach(() => {
  view?.unmount();
  harness?.dispose();
  updateConfig({ defaultIdentity: "developer" });
  harness = undefined;
  view = undefined;
});

describe("Classic identity switcher", () => {
  it("renders pills on a fresh session and switches by clicking each pill", async () => {
    const h = await mount(120);
    const regions = h.wiring.identitySwitcherHitRegions!;
    expect(regions.developer).toBeDefined();
    expect(regions.hacker).toBeDefined();
    const row = statusLine();
    expect(row).toContain("● Developer");
    expect(row).toContain("Hacker");
    expect(row.slice(regions.hacker!.left, regions.hacker!.left + regions.hacker!.width)).toBe(" ○ Hacker ");

    h.wiring.handleMouse(mouse(regions.hacker!.left + 1, regions.hacker!.top));
    expect(h.services.session.getState().identity).toBe("hacker");
    expect(h.toastTexts().filter((text) => text.includes("Identity"))).toEqual(["Identity · Hacker"]);
    expect(h.toastTexts().join(" ")).not.toMatch(/Aqua|Orange|theme:/);
    await expect.poll(() => statusLine()).toContain("● Hacker");
    expect(statusLine()).toContain("Developer");
    expect(h.wiring.identitySwitcherHitRegions).toBeDefined();

    const updated = h.wiring.identitySwitcherHitRegions!;
    h.wiring.handleMouse(mouse(updated.developer!.left + 1, updated.developer!.top));
    expect(h.services.session.getState().identity).toBe("developer");
    await expect.poll(() => statusLine()).toContain("● Developer");
  });

  it("ignores clicks while an overlay is open and hides once history exists", async () => {
    const h = await mount(120);
    const region = h.wiring.identitySwitcherHitRegions!.hacker!;
    h.services.overlay.openPicker(
      { title: "Pick", options: [{ value: "a", label: "a", description: "" }] },
      () => undefined,
    );
    await expect.poll(() => h.wiring.identitySwitcherHitRegions).toBeUndefined();
    h.wiring.handleMouse(mouse(region.left + 1, region.top));
    expect(h.services.session.getState().identity).toBe("developer");
    h.services.overlay.close();
    await expect.poll(() => h.wiring.identitySwitcherHitRegions).toBeDefined();

    h.services.session.loadHistory([{ role: "user", content: "hello" }], { identity: "developer" });
    await expect.poll(() => h.wiring.identitySwitcherHitRegions).toBeUndefined();
    expect(statusLine()).not.toContain("Developer");
  });

  it("toggles with F6, gates Ctrl+I behind Kitty capability, and leaves Tab alone", async () => {
    const h = await mount(120);
    h.wiring.handleData("\x1b[17~");
    expect(h.services.session.getState().identity).toBe("hacker");
    h.wiring.handleData("\x1b[17~");
    expect(h.services.session.getState().identity).toBe("developer");

    h.wiring.handleData("\x1b[105;5u");
    expect(h.services.session.getState().identity).toBe("developer");

    (h.services.capabilities as { kittyKeyboard: boolean }).kittyKeyboard = true;
    h.wiring.handleData("\x1b[105;5u");
    expect(h.services.session.getState().identity).toBe("hacker");

    h.wiring.handleData("\t");
    expect(h.services.session.getState().identity).toBe("hacker");
  });
});
