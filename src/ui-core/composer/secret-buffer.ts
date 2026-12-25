import { deletionStart, type DeletionUnit } from "../input/draft-deletion.js";

const MASK_CHAR = "•";

export class SecretBuffer {
  private value = "";

  insert(text: string, cursorOffset: number): number {
    this.value = this.value.slice(0, cursorOffset) + text + this.value.slice(cursorOffset);
    return cursorOffset + text.length;
  }

  deleteBackward(cursorOffset: number): number {
    if (cursorOffset <= 0) return cursorOffset;
    this.value = this.value.slice(0, cursorOffset - 1) + this.value.slice(cursorOffset);
    return cursorOffset - 1;
  }

  deleteBefore(cursorOffset: number, unit: DeletionUnit): number {
    if (unit === "line") {
      this.clear();
      return 0;
    }
    const start = deletionStart(this.value.slice(0, cursorOffset), unit);
    this.value = this.value.slice(0, start) + this.value.slice(cursorOffset);
    return start;
  }

  deleteForward(cursorOffset: number): number {
    if (cursorOffset >= this.value.length) return cursorOffset;
    this.value = this.value.slice(0, cursorOffset) + this.value.slice(cursorOffset + 1);
    return cursorOffset;
  }

  clear(): void {
    this.value = "";
  }

  get length(): number {
    return this.value.length;
  }

  masked(): string {
    return MASK_CHAR.repeat(this.value.length);
  }

  /** The only sanctioned way to read the plaintext back out. */
  reveal(): string {
    return this.value;
  }

  toString(): string {
    return this.masked();
  }

  toJSON(): string {
    return this.masked();
  }
}
