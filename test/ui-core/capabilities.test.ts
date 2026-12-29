import { describe, expect, it } from "vitest";
import {
  DEFAULT_COLUMNS,
  DEFAULT_ROWS,
  detectCapabilities,
  resolveOpenTuiCapabilities,
  restoreSudoTruecolorHint,
  type CapabilityEnv,
} from "../../src/ui-core/bootstrap/capabilities.js";

function makeEnv(overrides: Partial<CapabilityEnv> = {}): CapabilityEnv {
  return {
    env: {},
    stdoutIsTTY: true,
    stdinIsTTY: true,
    columns: 120,
    rows: 40,
    ...overrides,
  };
}

describe("detectCapabilities color mode", () => {
  it("reports none and noColor when NO_COLOR is set", () => {
    const caps = detectCapabilities(makeEnv({ env: { NO_COLOR: "1" } }));
    expect(caps.colorMode).toBe("none");
    expect(caps.noColor).toBe(true);
  });

  it("reports truecolor via COLORTERM", () => {
    const caps = detectCapabilities(makeEnv({ env: { COLORTERM: "truecolor" } }));
    expect(caps.colorMode).toBe("truecolor");
    expect(caps.noColor).toBe(false);
  });

  it("reports truecolor for known terminal programs", () => {
    const caps = detectCapabilities(
      makeEnv({ env: { TERM_PROGRAM: "iTerm.app" } }),
    );
    expect(caps.colorMode).toBe("truecolor");
  });

  it("reports 256 color for 256-color TERM", () => {
    const caps = detectCapabilities(
      makeEnv({ env: { TERM: "xterm-256color" } }),
    );
    expect(caps.colorMode).toBe("256");
  });

  it("reports none when not a TTY", () => {
    const caps = detectCapabilities(makeEnv({ stdoutIsTTY: false }));
    expect(caps.colorMode).toBe("none");
    expect(caps.isTTY).toBe(false);
  });

  it("restores the lost truecolor hint for sudo on a 256-color terminal", () => {
    const env: Record<string, string | undefined> = {
      TERM: "xterm-256color",
      SUDO_USER: "aniket",
    };
    restoreSudoTruecolorHint(env);

    expect(env.COLORTERM).toBe("truecolor");
    expect(detectCapabilities(makeEnv({ env })).colorMode).toBe("truecolor");
  });

  it("leaves explicit and non-sudo color settings unchanged", () => {
    const noColor = { TERM: "xterm-256color", SUDO_USER: "aniket", NO_COLOR: "1" };
    const plain = { TERM: "xterm-256color" };
    restoreSudoTruecolorHint(noColor);
    restoreSudoTruecolorHint(plain);

    expect(noColor.COLORTERM).toBeUndefined();
    expect(plain.COLORTERM).toBeUndefined();
  });
});

describe("resolveOpenTuiCapabilities", () => {
  it("uses terminal-native appearance identically with normal and stripped environments", () => {
    const normalEnv = {
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      COLORFGBG: "0;15",
    };
    const strippedEnv = { TERM: "xterm" };
    const native = { themeMode: "light" as const, rgb: true, ansi256: true };
    const normal = resolveOpenTuiCapabilities(
      detectCapabilities(makeEnv({ env: normalEnv })),
      normalEnv,
      native,
    );
    const privileged = resolveOpenTuiCapabilities(
      detectCapabilities(makeEnv({ env: strippedEnv })),
      strippedEnv,
      native,
    );

    expect({ themeHint: normal.themeHint, colorMode: normal.colorMode }).toEqual({
      themeHint: "light",
      colorMode: "truecolor",
    });
    expect({ themeHint: privileged.themeHint, colorMode: privileged.colorMode }).toEqual({
      themeHint: normal.themeHint,
      colorMode: normal.colorMode,
    });
  });

  it("falls back to the detected depth instead of clamping to 16 colors", () => {
    const env = { TERM: "xterm-256color", COLORTERM: "truecolor" };
    const resolved = resolveOpenTuiCapabilities(
      detectCapabilities(makeEnv({ env })),
      env,
    );

    expect(resolved.colorMode).toBe("truecolor");
    expect(resolved.themeHint).toBe("dark");
  });

  it("keeps the deepest provable depth when sudo strips COLORTERM", () => {
    const userEnv = {
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      COLORFGBG: "15;0",
    };
    const sudoEnv = {
      TERM: "xterm-256color",
      SUDO_USER: "aniket",
      SUDO_UID: "1000",
      HOME: "/root",
    };

    const user = resolveOpenTuiCapabilities(
      detectCapabilities(makeEnv({ env: userEnv })),
      userEnv,
    );
    const privileged = resolveOpenTuiCapabilities(
      detectCapabilities(makeEnv({ env: sudoEnv })),
      sudoEnv,
    );

    expect(user.colorMode).toBe("truecolor");
    expect(privileged.colorMode).toBe("256");
    expect(privileged.themeHint).toBe(user.themeHint);
  });

  it("never downgrades below the depth the terminal advertises", () => {
    const env = { TERM: "xterm-256color" };
    const resolved = resolveOpenTuiCapabilities(
      detectCapabilities(makeEnv({ env })),
      env,
      { rgb: false, ansi256: false, themeMode: null },
    );

    expect(resolved.colorMode).toBe("256");
  });

  it("keeps the detected theme when native appearance reports none", () => {
    const env = { TERM: "xterm-256color", COLORFGBG: "0;15" };
    const resolved = resolveOpenTuiCapabilities(
      detectCapabilities(makeEnv({ env })),
      env,
      { rgb: true, ansi256: true, themeMode: null },
    );

    expect(resolved.themeHint).toBe("light");
  });

  it("preserves explicit CLAI_THEME, NO_COLOR, and FORCE_COLOR overrides", () => {
    const native = { themeMode: "light" as const, rgb: true, ansi256: true };
    const themeEnv = { CLAI_THEME: "dark" };
    const noColorEnv = { NO_COLOR: "1" };
    const forceColorEnv = { FORCE_COLOR: "2" };

    expect(
      resolveOpenTuiCapabilities(
        detectCapabilities(makeEnv({ env: themeEnv })),
        themeEnv,
        native,
      ).themeHint,
    ).toBe("dark");
    expect(
      resolveOpenTuiCapabilities(
        detectCapabilities(makeEnv({ env: noColorEnv })),
        noColorEnv,
        native,
      ),
    ).toMatchObject({ colorMode: "none", noColor: true });
    expect(
      resolveOpenTuiCapabilities(
        detectCapabilities(makeEnv({ env: forceColorEnv })),
        forceColorEnv,
        native,
      ),
    ).toMatchObject({ colorMode: "256", noColor: false });
  });

  it("does not enable native color for non-TTY streams", () => {
    const detected = detectCapabilities(makeEnv({ stdoutIsTTY: false }));
    expect(
      resolveOpenTuiCapabilities(detected, {}, {
        themeMode: "light",
        rgb: true,
        ansi256: true,
      }).colorMode,
    ).toBe("none");
  });
});

describe("detectCapabilities keyboard protocol", () => {
  it("detects kitty keyboard for kitty-family terminals and enables Shift+Enter", () => {
    const caps = detectCapabilities(makeEnv({ env: { TERM: "xterm-kitty" } }));
    expect(caps.kittyKeyboard).toBe(true);
    expect(caps.canDistinguishShiftEnter).toBe(true);
  });

  it("does not claim Shift+Enter on a plain terminal", () => {
    const caps = detectCapabilities(makeEnv({ env: { TERM: "xterm-256color" } }));
    expect(caps.kittyKeyboard).toBe(false);
    expect(caps.canDistinguishShiftEnter).toBe(false);
  });

  it("never enables kitty keyboard on a non-TTY", () => {
    const caps = detectCapabilities(
      makeEnv({ stdoutIsTTY: false, env: { TERM: "xterm-kitty" } }),
    );
    expect(caps.kittyKeyboard).toBe(false);
  });
});

describe("detectCapabilities image placeholders", () => {
  const detect = (env: Record<string, string>) => detectCapabilities(makeEnv({ env: { COLORTERM: "truecolor", ...env } })).imagePlaceholders;
  const iterm = { TERM_PROGRAM: "iTerm.app", TERM_PROGRAM_VERSION: "3.7.11" };

  it("is on for terminals that draw kitty Unicode placeholders", () => {
    expect(detect(iterm)).toBe(true);
    expect(detect({ TERM: "xterm-kitty" })).toBe(true);
    expect(detect({ TERM_PROGRAM: "ghostty" })).toBe(true);
  });

  it("is off where the pictures would not show", () => {
    expect(detect({ ...iterm, TERM_PROGRAM_VERSION: "3.7.5" })).toBe(false);
    expect(detect({ TERM_PROGRAM: "Apple_Terminal" })).toBe(false);
    expect(detect({ ...iterm, TMUX: "/tmp/tmux-501/default,1,0" })).toBe(false);
    expect(detect({ ...iterm, ZELLIJ: "0" })).toBe(false);
    expect(detect({ ...iterm, FORCE_COLOR: "2" })).toBe(false);
    expect(detect({ ...iterm, LANG: "C" })).toBe(false);
  });
});

describe("detectCapabilities misc", () => {
  it("falls back to default dimensions when unknown", () => {
    const caps = detectCapabilities(
      makeEnv({ columns: undefined, rows: undefined }),
    );
    expect(caps.columns).toBe(DEFAULT_COLUMNS);
    expect(caps.rows).toBe(DEFAULT_ROWS);
  });

  it("detects unicode from UTF-8 locale and denies otherwise", () => {
    expect(
      detectCapabilities(makeEnv({ env: { LANG: "en_US.UTF-8" } })).unicode,
    ).toBe(true);
    expect(
      detectCapabilities(makeEnv({ env: { LANG: "C" } })).unicode,
    ).toBe(false);
  });

  it("honors reduced-motion opt-ins", () => {
    expect(
      detectCapabilities(makeEnv({ env: { CLAI_REDUCED_MOTION: "1" } }))
        .reducedMotion,
    ).toBe(true);
    expect(detectCapabilities(makeEnv()).reducedMotion).toBe(false);
  });

  it("derives a theme hint from COLORFGBG and explicit override", () => {
    expect(
      detectCapabilities(makeEnv({ env: { COLORFGBG: "15;0" } })).themeHint,
    ).toBe("dark");
    expect(
      detectCapabilities(makeEnv({ env: { COLORFGBG: "0;15" } })).themeHint,
    ).toBe("light");
    expect(
      detectCapabilities(makeEnv({ env: { CLAI_THEME: "light" } })).themeHint,
    ).toBe("light");
    expect(detectCapabilities(makeEnv()).themeHint).toBe("unknown");
  });
});
