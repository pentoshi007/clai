import { describe, expect, it } from "vitest";
import { nativeArchitecture, restoreChildEnvironment, windowsRuntimeEnvironment } from "../../src/os/windows-architecture.js";

const emulated = { PROCESSOR_ARCHITECTURE: "AMD64", PROCESSOR_IDENTIFIER: "ARMv8 (64-bit) Family 8 Model 0 Revision   0," };

describe("Windows x64 emulation", () => {
  it.each([
    emulated,
    { PROCESSOR_ARCHITECTURE: "AMD64", PROCESSOR_ARCHITEW6432: "arm64" },
    { PROCESSOR_ARCHITECTURE: "ARM64" },
    { PROCESSOR_IDENTIFIER: "ARM64 Family 8" },
  ])("prefers native updates and isolates the emulated JIT setting: %j", env => {
    expect(nativeArchitecture("win32", "x64", env)).toBe("arm64");
    const compat = windowsRuntimeEnvironment(env, "win32", "x64");
    expect(compat).toEqual({ ...env, BUN_JSC_useJIT: "false", CLAI_EMULATED_X64: "1" });
    expect(env).not.toHaveProperty("BUN_JSC_useJIT");
    expect(windowsRuntimeEnvironment(compat, "win32", "x64")).toBe(compat);
    restoreChildEnvironment(compat);
    expect(compat).toEqual(env);
  });

  it.each([{}, { PROCESSOR_IDENTIFIER: "Intel64 Family 6" }, { PROCESSOR_IDENTIFIER: "AMD64 Family 25" }])("leaves native x64 alone: %j", env => {
    expect(nativeArchitecture("win32", "x64", env)).toBe("x64");
    expect(windowsRuntimeEnvironment(env, "win32", "x64")).toBe(env);
  });

  it("leaves native ARM, non-Windows systems, and explicit engine settings alone", () => {
    expect(windowsRuntimeEnvironment(emulated, "win32", "arm64")).toBe(emulated);
    expect(windowsRuntimeEnvironment(emulated, "darwin", "x64")).toBe(emulated);
    expect(windowsRuntimeEnvironment(emulated, "linux", "x64")).toBe(emulated);
    const forced = { ...emulated, BUN_JSC_useJIT: "true" };
    expect(windowsRuntimeEnvironment(forced, "win32", "x64")).toBe(forced);
  });
});
