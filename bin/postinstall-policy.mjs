export function shouldSkipBunInstall(platform = process.platform) {
  return platform === "win32";
}

export function bundledBunPackage(platform = process.platform, arch = process.arch) {
  const supportedPlatform = platform === "darwin" || platform === "linux";
  const supportedArch = arch === "arm64" || arch === "x64";
  if (!supportedPlatform || !supportedArch) return undefined;
  return `@oven/bun-${platform}-${arch === "arm64" ? "aarch64" : "x64-baseline"}`;
}
