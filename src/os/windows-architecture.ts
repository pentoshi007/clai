export function nativeArchitecture(
  platform = process.platform,
  arch = process.arch,
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.Architecture {
  if (platform !== "win32" || arch !== "x64") return arch;
  const arm = env.PROCESSOR_ARCHITEW6432?.toUpperCase() === "ARM64" ||
    env.PROCESSOR_ARCHITECTURE?.toUpperCase() === "ARM64" ||
    /^ARM(?:v\d+|64)\b/i.test(env.PROCESSOR_IDENTIFIER ?? "");
  return arm ? "arm64" : arch;
}

export function windowsRuntimeEnvironment(
  env: NodeJS.ProcessEnv,
  platform = process.platform,
  arch = process.arch,
): NodeJS.ProcessEnv {
  if (nativeArchitecture(platform, arch, env) === arch || env.BUN_JSC_useJIT !== undefined) return env;
  return { ...env, BUN_JSC_useJIT: "false", CLAI_EMULATED_X64: "1" };
}

export function restoreChildEnvironment(env: NodeJS.ProcessEnv): void {
  if (env.CLAI_EMULATED_X64 !== "1") return;
  delete env.CLAI_EMULATED_X64;
  delete env.BUN_JSC_useJIT;
}
