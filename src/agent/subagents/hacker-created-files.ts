import { join } from "node:path";
import { readSafeJson, writeAtomicText } from "./atomic-store.js";

export const CREATED_FILES_NAME = "created.json";
const MAX_RECORD_BYTES = 1_048_576;

const isPathKeyList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string");

export class CreatedFiles {
  private readonly path: string;
  private readonly keys: Set<string>;
  private unsaved = false;

  constructor(runDir: string) {
    this.path = join(runDir, CREATED_FILES_NAME);
    this.keys = new Set(readSafeJson(this.path, MAX_RECORD_BYTES, isPathKeyList));
  }

  has(key: string): boolean {
    return this.keys.has(key);
  }

  add(keys: readonly string[]): void {
    const fresh = keys.filter((key) => !this.keys.has(key));
    for (const key of fresh) this.keys.add(key);
    if (fresh.length || this.unsaved) this.save();
  }

  private save(): void {
    try {
      writeAtomicText(this.path, JSON.stringify([...this.keys]));
      this.unsaved = false;
    } catch {
      this.unsaved = true;
    }
  }
}
