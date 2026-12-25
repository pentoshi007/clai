import { afterEach, expect, it } from "vitest";
import { createRuntimeViewServices, type RuntimeViewServicesOptions } from "../../src/session-runtime/view-services.js";
import type { AppServices } from "../../src/ui-core/bootstrap/composition-root.js";
import { viewFullToast } from "../../src/ui-core/notify.js";
import { createHarness, type Harness } from "../classic/app/harness.js";

let harness: Harness | undefined;
let view: AppServices | undefined;
afterEach(() => { view?.dispose(); harness?.dispose(); });

it("opens the complete session message from an attached view", () => {
  harness = createHarness();
  const stdout = { columns: 100, rows: 30, write: () => true };
  view = createRuntimeViewServices({
    shared: harness.services,
    terminal: { stdout } as unknown as RuntimeViewServicesOptions["terminal"],
    options: { env: {} } as RuntimeViewServicesOptions["options"],
    runSession: (_method, action) => action(),
    minimise: () => false, switchSession: () => false, repaint: () => false, hasOtherViews: () => false,
  });
  const message = `first line\n${"details of the failure ".repeat(40)}LAST_WORD`;
  view.session.notice("warn", message);
  expect(viewFullToast(view)).toBe(true);
  expect(view.overlay.getState()).toMatchObject({ kind: "pager", title: "Warning", body: message });
});
