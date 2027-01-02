import assert from "node:assert/strict";
import { act, createElement } from "react";
import { testRender } from "@opentui/react/test-utils";
import { App } from "../../src/tui-v2/app/App.js";
import { createCompositionRoot } from "../../src/ui-core/bootstrap/composition-root.js";
import { detectCapabilities } from "../../src/ui-core/bootstrap/capabilities.js";
import { ServicesProvider } from "../../src/ui-core/react/providers.js";
import { attachCommandHandlers } from "../../src/ui-core/commands/command-handlers.js";
import type { QuestionAnswer, QuestionRequest } from "../../src/app/ports/question-port.js";

const services = createCompositionRoot({
  noHistory: true, provider: "openai", model: "test-model",
  persistence: { async saveSession() {}, async loadPlan() { return undefined; }, async savePlan() {}, async deletePlan() {} },
  capabilities: detectCapabilities({ env: { COLORTERM: "truecolor" }, stdoutIsTTY: true, stdinIsTTY: true, columns: 100, rows: 30 }),
});
attachCommandHandlers(services);
const setup = await testRender(createElement(ServicesProvider, { services, children: createElement(App) }), {
  width: 100, height: 30, kittyKeyboard: true, useThread: false,
});
const settle = async (action: () => unknown = () => undefined): Promise<string> => {
  await act(async () => { action(); await new Promise((resolve) => setTimeout(resolve, 40)); });
  await act(async () => { await setup.flush(); });
  return setup.captureCharFrame();
};

const request: QuestionRequest = {
  questions: [
    {
      question: "Which session store should the API use?",
      header: "Storage",
      options: [
        { label: "Postgres (Recommended)", description: "Already provisioned" },
        { label: "Redis", description: "New service to run" },
      ],
      multiSelect: false,
    },
    { question: "Anything to add?", options: [{ label: "No" }], multiSelect: false },
  ],
};

try {
  let answers!: Promise<readonly QuestionAnswer[] | undefined>;
  const frame = await settle(() => {
    answers = services.ports.askUser!(request);
  });
  assert.ok(setup.renderer.root.findDescendantById("question-modal"), frame);
  assert.match(frame, /MAIN · STORAGE 1\/2/);
  assert.match(frame, /Which session store should the API use\?/);
  assert.match(frame, /1\. Postgres \(Recommended\)/);
  assert.match(frame, /3\. Type your own answer/);
  assert.match(frame, /esc skip/);

  const second = await settle(() => setup.mockInput.pressKey("2"));
  assert.match(second, /Anything to add\?/);
  assert.match(second, /1\. No/);
  assert.match(second, /2\. Type your own answer/);
  await settle(() => setup.mockInput.pressKey("2"));
  for (const char of "cache") await settle(() => setup.mockInput.pressKey(char));
  const editing = await settle(() => setup.mockInput.pressEscape());
  assert.equal(services.overlay.getState().kind, "question", editing);
  await settle(() => setup.mockInput.pressKey("2"));
  for (const char of "ttl") await settle(() => setup.mockInput.pressKey(char));
  await settle(() => setup.mockInput.pressEnter());
  assert.deepEqual(await answers, [{ selected: ["Redis"] }, { selected: [], custom: "ttl" }]);
  assert.equal(services.overlay.getState().kind, "none");

  let skipped!: Promise<readonly QuestionAnswer[] | undefined>;
  await settle(() => {
    skipped = services.ports.askUser!(request);
  });
  await settle(() => setup.mockInput.pressEscape());
  assert.equal(await skipped, undefined);
  const longLabel = "Keep sessions in Postgres with a nightly cleanup job, per-tenant retention windows, and an audit trail for every revocation";
  const longDescription = "Reuses the existing database cluster, its backups, and the on-call runbooks the team already maintains";
  let long!: Promise<readonly QuestionAnswer[] | undefined>;
  const wrapped = await settle(() => {
    long = services.ports.askUser!({
      questions: [{ question: "Session storage?", options: [{ label: longLabel, description: longDescription }, { label: "Redis" }], multiSelect: false }],
    });
  });
  const flattened = wrapped.replace(/[│╭╮╰╯─›]/g, " ").replace(/\s+/g, " ");
  assert.ok(flattened.includes(longLabel), wrapped);
  assert.ok(flattened.includes(longDescription), wrapped);
  await settle(() => setup.mockInput.pressKey("1"));
  assert.deepEqual(await long, [{ selected: [longLabel] }]);
  for (const mode of [true, "secret"] as const) {
    const request: QuestionRequest = { questions: [{ question: "Source?", multiSelect: false,
      options: [{ label: "Enter value", requiresInput: mode }, { label: "Default" }] }] };
    await settle(() => { answers = services.ports.askUser!(request); });
    const editor = await settle(() => setup.mockInput.pressKey("1"));
    assert.match(editor, /Enter value/);
    assert.ok(editor.includes(mode === "secret" ? "Save to /creds" : "Type or paste"));
    const pasted = await settle(() => setup.mockInput.pasteBracketedText("fixture123"));
    assert.equal(pasted.includes("fixture123"), mode !== "secret");
    await settle(() => setup.mockInput.pressEnter());
    assert.deepEqual(await answers, [{ selected: ["Enter value"], inputs: [{ label: "Enter value", value: "fixture123" }] }]);
  }
  const cancel = new AbortController();
  const child = { questions: request.questions.slice(0, 1), requester: { number: 2, title: "Review docs" } };
  const active = await settle(() => {
    skipped = services.ports.askUser!({ ...child, signal: cancel.signal });
    answers = services.ports.askUser!({ ...child, requester: { number: 3, title: "Review UI" } });
  });
  assert.match(active, /SUB-2 · STORAGE · REVIEW DOCS/);
  await settle(() => setup.mockInput.pressKey("3"));
  await settle(() => setup.mockInput.pasteBracketedText("old draft"));
  const next = await settle(() => cancel.abort());
  assert.equal(await skipped, undefined);
  assert.match(next, /SUB-3 · STORAGE · REVIEW UI/);
  assert.doesNotMatch(next, /old draft/);
  await settle(() => setup.mockInput.pressKey("2"));
  assert.deepEqual(await answers, [{ selected: ["Redis"] }]);
  let password!: Promise<string | undefined>;
  const masked = await settle(() => {
    password = services.ports.requestSecret!({ requester: child.requester, title: "Administrator access", prompt: "Password for sudo" });
    answers = services.ports.askUser!(request);
  });
  assert.match(masked, /SUB-2 · ADMINISTRATOR ACCESS · REVIEW DOCS/);
  const typed = await settle(() => setup.mockInput.pasteBracketedText("dummy-password"));
  assert.doesNotMatch(typed, /dummy-password/);
  const after = await settle(() => setup.mockInput.pressEnter());
  assert.equal(await password, "dummy-password");
  assert.match(after, /MAIN · STORAGE 1\/2/);
  await settle(() => setup.mockInput.pressEscape());
  assert.equal(await answers, undefined);
  for (const identity of ["developer", "hacker"] as const) {
    await act(async () => {
      services.session.setIdentity(identity);
      await services.commands.dispatch({ name: "effort", args: "ultra" });
    });
    assert.equal(services.session.identity, identity);
    assert.equal(services.session.subagents.enabled, true);
    const controller = new AbortController();
    let grant!: Promise<boolean>;
    let deletion!: Promise<boolean>;
    const prompt = await settle(() => {
      grant = services.ports.confirm!.confirmPentest(undefined, { requester: child.requester, signal: controller.signal });
      deletion = services.ports.confirm!.confirmTool({ name: "fs.delete", args: { path: "old.txt" } }, { requester: "main", reason: "Check the old draft" });
    });
    assert.match(prompt, /sub-2 · Session authorization · Review docs/);
    const confirm = await settle(() => controller.abort());
    assert.equal(await grant, false);
    assert.match(confirm, /main · fs\.delete/);
    assert.equal(confirm.match(/Check the old draft/g)?.length, 1);
    await settle(() => setup.mockInput.pressKey("n"));
    assert.equal(await deletion, false);
    await act(async () => { await services.commands.dispatch({ name: "orchestration", args: "off" }); });
    assert.equal(services.session.subagents.enabled, false);
    assert.equal(services.session.getState().thinking.ultra, true);
  }
  console.log("Native question modal passed");
} finally {
  setup.renderer.destroy();
  services.dispose?.();
}
