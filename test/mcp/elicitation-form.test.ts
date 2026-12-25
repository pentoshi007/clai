import { describe, expect, it, vi } from "vitest";
import { FocusController } from "../../src/ui-core/controllers/focus-controller.js";
import { OverlayController } from "../../src/ui-core/controllers/overlay-controller.js";
import { createElicitationPrompt } from "../../src/ui-core/mcp/elicitation-form.js";

function setup() {
  const overlay = new OverlayController(new FocusController());
  const prompt = createElicitationPrompt(() => overlay);
  const ask = (properties: Record<string, unknown>, required: string[] = [], signal?: AbortSignal, message = "Details") =>
    prompt({ serverName: "demo", toolName: "act", message, requestedSchema: { type: "object", properties, required }, signal });
  const opened = (kind: string) => vi.waitFor(() => expect(overlay.getState().kind).toBe(kind));
  const choose = async (...selected: string[]) => {
    await opened("question");
    overlay.answerQuestions([{ selected }]);
  };
  const type = async (text: string | undefined) => {
    await opened("secret");
    overlay.answerSecret(text);
  };
  return { overlay, ask, choose, type, opened };
}

describe("MCP elicitation form", () => {
  it("collects every primitive field type", async () => {
    const { ask, choose, type } = setup();
    const result = ask({
      urgent: { type: "boolean" },
      color: { type: "string", oneOf: [{ const: "r", title: "Red" }, { const: "b", title: "Blue" }] },
      tags: { type: "array", items: { enum: ["a", "b", "c"] } },
      count: { type: "integer" },
      note: { type: "string" },
    }, ["urgent", "color", "tags", "count"]);
    await choose("No");
    await choose("Blue");
    await choose("a", "c");
    await type("many");
    await type("3");
    await type("");
    expect(await result).toEqual({ action: "accept", content: { urgent: false, color: "b", tags: ["a", "c"], count: 3 } });
  });

  it("never accepts a typed answer or a dismissal as a choice", async () => {
    const { overlay, ask, opened } = setup();
    const schema = { ok: { type: "string", enum: ["ALLOW", "DENY"] } };
    const typed = ask(schema, ["ok"]);
    await opened("question");
    overlay.answerQuestions([{ selected: [], custom: "ALLOW" }]);
    expect(await typed).toEqual({ action: "cancel" });
    const dismissed = ask(schema, ["ok"]);
    await opened("question");
    overlay.cancelBlockingPrompt();
    expect(await dismissed).toEqual({ action: "cancel" });
  });

  it("queues parallel requests and waits for an open dialog", async () => {
    const { overlay, ask, choose, opened } = setup();
    const schema = { ok: { type: "boolean" } };
    const existing = overlay.openSecret({ title: "Existing", prompt: "" });
    const first = ask(schema, ["ok"]);
    const second = ask(schema, ["ok"]);
    await opened("secret");
    overlay.answerSecret("done");
    expect(await existing).toBe("done");
    await choose("Yes");
    expect(await first).toEqual({ action: "accept", content: { ok: true } });
    await choose("No");
    expect(await second).toEqual({ action: "accept", content: { ok: false } });
  });

  it("closes the dialog when the call is cancelled", async () => {
    const { overlay, ask, opened } = setup();
    const controller = new AbortController();
    const pending = ask({ ok: { type: "boolean" } }, ["ok"], controller.signal);
    await opened("question");
    controller.abort();
    expect(await pending).toEqual({ action: "cancel" });
    expect(overlay.isOpen()).toBe(false);
  });

  it("keeps long messages from hiding the choices", async () => {
    const { overlay, ask, choose, opened } = setup();
    const pending = ask({ ok: { type: "boolean", title: "Proceed?" } }, ["ok"], undefined, "line\n".repeat(500));
    await opened("question");
    const state = overlay.getState();
    const question = state.kind === "question" ? state.request.questions[0]!.question : "";
    expect(question.split("\n").length).toBeLessThan(16);
    expect(question).toContain("(message shortened)");
    expect(question).toContain("Proceed?");
    await choose("Yes");
    await pending;
  });
});
