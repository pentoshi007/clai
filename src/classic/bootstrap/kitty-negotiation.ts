export const KITTY_KEYBOARD_QUERY = "\x1b[?u";
export const KITTY_KEYBOARD_ON = "\x1b[>5u";
export const KITTY_KEYBOARD_OFF = "\x1b[<u";

const KITTY_KEYBOARD_REPLY = /\x1b\[\?\d+u/;
const PARTIAL_REPLY_CHARS = 8;

type Phase = "idle" | "queried" | "enabled";

export class KittyNegotiation {
  private phase: Phase = "idle";
  private tail = "";

  constructor(private readonly emit: (sequence: string) => void) {}

  start(): void {
    if (this.phase !== "idle") return;
    this.phase = "queried";
    this.tail = "";
    this.emit(KITTY_KEYBOARD_QUERY);
  }

  observe(chunk: string): void {
    if (this.phase !== "queried") return;
    const received = this.tail + chunk;
    if (!KITTY_KEYBOARD_REPLY.test(received)) {
      this.tail = received.slice(-PARTIAL_REPLY_CHARS);
      return;
    }
    this.phase = "enabled";
    this.tail = "";
    this.emit(KITTY_KEYBOARD_ON);
  }

  stop(): void {
    if (this.phase === "enabled") this.emit(KITTY_KEYBOARD_OFF);
    this.phase = "idle";
  }
}
