import { describe, expect, it, vi } from "vitest";
import { slashCommands } from "../../src/app/commands/catalog.js";
import type { AppServices } from "../../src/ui-core/bootstrap/composition-root.js";
import { SETUP_PROMPT, handleSetup } from "../../src/ui-core/commands/setup-commands.js";

function fakeServices(running: boolean) {
  const submit = vi.fn(async () => ({ status: "completed" }));
  const enqueue = vi.fn();
  const services = {
    session: { getState: () => ({ running }), submit, enqueue },
  } as unknown as AppServices;
  return { services, submit, enqueue };
}

describe("/setup command", () => {
  it("is catalogued and submits a normal prompt that references the tooling inventory", async () => {
    expect(slashCommands.filter((entry) => entry.command === "/setup")).toHaveLength(1);
    const { services, submit, enqueue } = fakeServices(false);
    await handleSetup(services, { name: "setup", args: "", context: "global" });
    expect(submit).toHaveBeenCalledExactlyOnceWith(SETUP_PROMPT);
    expect(enqueue).not.toHaveBeenCalled();
    expect(SETUP_PROMPT).toContain("clai-superman-skill");
    expect(SETUP_PROMPT).toContain("references/tooling-by-phase.md");
    expect(SETUP_PROMPT).toContain("Tool inventory (the /setup list)");
    expect(SETUP_PROMPT).toContain("Skip any tool that is not available or supported on this machine's OS or architecture");
  });

  it("queues like a typed prompt while a turn is running and forwards extra instructions", async () => {
    const { services, submit, enqueue } = fakeServices(true);
    await handleSetup(services, { name: "setup", args: "only the recon tools", context: "global" });
    expect(submit).not.toHaveBeenCalled();
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls[0]?.[0]).toBe(`${SETUP_PROMPT}\n\nAdditional instructions: only the recon tools`);
  });
});
