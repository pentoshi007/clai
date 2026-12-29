type TerminalEnv = Readonly<Record<string, string | undefined>>;

const KITTY_KEYBOARD_TERMINALS = ["kitty", "ghostty", "wezterm", "foot", "iterm", "alacritty"];
const GHOSTTY_OPTION_BACKSPACE_FIXED: readonly number[] = [1, 4, 0];

function terminalNames(env: TerminalEnv): readonly string[] {
  return [env.TERM, env.TERM_PROGRAM, env.LC_TERMINAL].map((name) => (name ?? "").toLowerCase());
}

export function versionAtLeast(version: string | undefined, minimum: readonly number[]): boolean {
  const parts = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(version ?? "")?.slice(1).map((part) => Number(part ?? 0));
  if (!parts) return false;
  const difference = minimum
    .map((part, index) => (parts[index] ?? 0) - part)
    .find((delta) => delta !== 0);
  return difference === undefined || difference > 0;
}

function dropsOptionBackspace(env: TerminalEnv, platform: string | undefined): boolean {
  if (!terminalNames(env).some((name) => name.includes("ghostty"))) return false;
  const terminalIsLocal = !env.SSH_TTY && platform !== undefined;
  if (terminalIsLocal && platform !== "darwin") return false;
  return !versionAtLeast(env.TERM_PROGRAM_VERSION, GHOSTTY_OPTION_BACKSPACE_FIXED);
}

export function speaksKittyKeyboard(env: TerminalEnv): boolean {
  return terminalNames(env).some((name) =>
    KITTY_KEYBOARD_TERMINALS.some((terminal) => name.includes(terminal)),
  );
}

export function shouldRequestKittyKeyboard(env: TerminalEnv, platform?: string): boolean {
  const override = env.CLAI_KITTY_KEYBOARD?.trim().toLowerCase();
  if (override) return !["0", "false", "no"].includes(override);
  return speaksKittyKeyboard(env) && !dropsOptionBackspace(env, platform);
}
