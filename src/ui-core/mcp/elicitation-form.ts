import { graphemeSlice } from "../rendering/text-width.js";
import {
  isRecord,
  type McpElicitationResult,
  type McpServerElicitationRequest,
} from "../../mcp/elicitation.js";
import type { OverlayController } from "../controllers/overlay-controller.js";
import { sanitizeDisplayText } from "../rendering/sanitize-display.js";

type FieldSchema = Readonly<Record<string, unknown>>;

interface Choice {
  readonly label: string;
  readonly value: unknown;
}

interface Field {
  readonly key: string;
  readonly label: string;
  readonly required: boolean;
  readonly schema: FieldSchema;
}

type Answer = { readonly value: unknown } | undefined;

const MAX_MESSAGE_LINES = 10;
const MAX_MESSAGE_CHARS = 800;
const SKIP: Choice = { label: "Skip", value: undefined };

function displayMessage(message: string): string {
  const lines = sanitizeDisplayText(message.replace(/\r\n?/g, "\n"))
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const text = lines.slice(0, MAX_MESSAGE_LINES).join("\n");
  const shortened = lines.length > MAX_MESSAGE_LINES || text.length > MAX_MESSAGE_CHARS;
  return shortened ? `${graphemeSlice(text, 0, MAX_MESSAGE_CHARS)}…\n(message shortened)` : text;
}

function displayLabel(value: unknown): string {
  return sanitizeDisplayText(String(value)).replace(/\s+/g, " ").trim();
}

function titledChoices(value: unknown): Choice[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter(isRecord).map((entry) => ({ value: entry.const, label: displayLabel(entry.title ?? entry.const) }));
}

function enumChoices(schema: FieldSchema): Choice[] | undefined {
  const { enum: values, enumNames } = schema;
  if (!Array.isArray(values)) return titledChoices(schema.oneOf ?? schema.anyOf);
  const names: readonly unknown[] = Array.isArray(enumNames) ? enumNames : [];
  return values.map((value, index) => ({ value, label: displayLabel(names[index] ?? value) }));
}

function distinctChoices(choices: readonly Choice[]): Choice[] {
  const counts = new Map<string, number>();
  for (const { label } of choices) counts.set(label, (counts.get(label) ?? 0) + 1);
  return choices.map((choice) =>
    counts.get(choice.label) === 1 ? choice : { ...choice, label: `${choice.label} (${displayLabel(choice.value)})` });
}

function fieldChoices({ schema, required }: Field): { choices: Choice[]; multiple: boolean } | undefined {
  const multiple = schema.type === "array";
  const source = multiple ? schema.items : schema;
  const choices = schema.type === "boolean"
    ? [{ label: "Yes", value: true }, { label: "No", value: false }]
    : isRecord(source) ? enumChoices(source) : undefined;
  if (!choices?.length) return undefined;
  return { choices: [...distinctChoices(choices), ...(required ? [] : [SKIP])], multiple };
}

function readFields(schema: Readonly<Record<string, unknown>>): Field[] {
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const properties = isRecord(schema.properties) ? schema.properties : {};
  return Object.entries(properties).map(([key, value]) => {
    const field = isRecord(value) ? value : {};
    const label = [field.title ?? key, field.description].filter(Boolean).map(displayLabel).join(" · ");
    return { key, label, required: required.has(key), schema: field };
  });
}

function parseText({ schema, required }: Field, text: string): Answer {
  if (!text.trim()) return required ? undefined : { value: undefined };
  if (schema.type === "number" || schema.type === "integer") {
    const value = Number(text);
    const valid = schema.type === "integer" ? Number.isSafeInteger(value) : Number.isFinite(value);
    return valid ? { value } : undefined;
  }
  return { value: text };
}

async function whenClosed(overlay: OverlayController, signal: AbortSignal | undefined): Promise<void> {
  while (overlay.isOpen() && !signal?.aborted) {
    await new Promise<void>((resolve) => {
      const finish = (): void => {
        unsubscribe();
        signal?.removeEventListener("abort", finish);
        resolve();
      };
      const unsubscribe = overlay.subscribe(finish);
      signal?.addEventListener("abort", finish, { once: true });
    });
  }
}

async function whileActive<T>(
  overlay: OverlayController,
  signal: AbortSignal | undefined,
  open: () => Promise<T | undefined>,
): Promise<T | undefined> {
  await whenClosed(overlay, signal);
  if (signal?.aborted) return undefined;
  const answer = open();
  const owner = overlay.getState();
  const onAbort = (): void => {
    if (overlay.getState() === owner) overlay.cancelBlockingPrompt();
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    return await answer;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

class ElicitationForm {
  private readonly title: string;
  private readonly message: string;

  constructor(
    private readonly overlay: OverlayController,
    private readonly request: McpServerElicitationRequest,
  ) {
    this.title = `${displayLabel(request.serverName)} · ${displayLabel(request.toolName)}`;
    this.message = displayMessage(request.message);
  }

  async collect(): Promise<McpElicitationResult> {
    const fields = readFields(this.request.requestedSchema);
    if (!fields.length) {
      const confirmed = await this.choose("Continue?", [{ label: "Accept", value: true }], false);
      return confirmed ? { action: "accept", content: {} } : { action: "cancel" };
    }
    const content: Record<string, unknown> = {};
    for (const field of fields) {
      const answer = await this.ask(field);
      if (!answer) return { action: "cancel" };
      if (answer.value !== undefined) content[field.key] = answer.value;
    }
    return { action: "accept", content };
  }

  private ask(field: Field): Promise<Answer> {
    const options = fieldChoices(field);
    return options ? this.choose(field.label, options.choices, options.multiple) : this.enterText(field);
  }

  private async choose(label: string, choices: readonly Choice[], multiple: boolean): Promise<Answer> {
    const question = [this.message, label].filter(Boolean).join("\n\n");
    const options = choices.map((choice) => ({ label: choice.label }));
    const answers = await whileActive(this.overlay, this.request.signal, () =>
      this.overlay.openQuestions({ questions: [{ header: this.title, question, multiSelect: multiple, choicesOnly: true, options }] }));
    const selected = choices.filter((choice) => answers?.[0]?.selected.includes(choice.label));
    if (!selected.length) return undefined;
    if (selected.includes(SKIP)) return { value: undefined };
    return { value: multiple ? selected.map((choice) => choice.value) : selected[0]?.value };
  }

  private async enterText(field: Field): Promise<Answer> {
    const initialValue = field.schema.default === undefined ? undefined : String(field.schema.default);
    let hint = field.required ? "" : "Leave empty to skip.";
    while (true) {
      const prompt = [this.message, field.label, hint].filter(Boolean).join("\n");
      const text = await whileActive(this.overlay, this.request.signal, () =>
        this.overlay.openSecret({ title: this.title, prompt, reveal: true, initialValue }));
      if (text === undefined) return undefined;
      const answer = parseText(field, text);
      if (answer) return answer;
      hint = `Enter a valid ${displayLabel(field.schema.type ?? "value")}. Esc cancels.`;
    }
  }
}

export function createElicitationPrompt(
  activeOverlay: () => OverlayController | undefined,
): (request: McpServerElicitationRequest) => Promise<McpElicitationResult> {
  let previous: Promise<unknown> = Promise.resolve();
  return (request) => {
    const answer = previous.then((): Promise<McpElicitationResult> | McpElicitationResult => {
      const overlay = activeOverlay();
      return overlay ? new ElicitationForm(overlay, request).collect() : { action: "cancel" };
    });
    previous = answer.catch(() => undefined);
    return answer;
  };
}
