export const releaseTargets = [
  "bun-darwin-arm64",
  "bun-darwin-x64",
  "bun-linux-x64",
  "bun-linux-arm64",
  "bun-windows-x64",
  "bun-windows-arm64",
] as const;

export type ReleaseTarget = typeof releaseTargets[number];

export const nativePackages = [
  "@opentui/core-darwin-arm64",
  "@opentui/core-darwin-x64",
  "@opentui/core-linux-arm64",
  "@opentui/core-linux-arm64-musl",
  "@opentui/core-linux-x64",
  "@opentui/core-linux-x64-musl",
  "@opentui/core-win32-arm64",
  "@opentui/core-win32-x64",
] as const;

export function parseReleaseTarget(value: string): ReleaseTarget {
  const target = releaseTargets.find((candidate) => candidate === value);
  if (!target) throw new Error(`Unsupported release target: ${value}`);
  return target;
}

export function targetNativePackages(target: ReleaseTarget): readonly string[] {
  if (target.includes("windows")) return [];
  const [, platform, arch] = target.split("-");
  return [`@opentui/core-${platform}-${arch}`];
}

export function targetBuildArguments(target: ReleaseTarget, output: string): string[] {
  const [, platform, arch] = target.split("-");
  const keep = new Set(targetNativePackages(target));
  const exclude: string[] = nativePackages.filter((name) => !keep.has(name));
  exclude.push("react-devtools-core");
  if (platform === "windows") exclude.push("@opentui/core", "@opentui/react");
  return [
    "build", "./src/index.ts", "--compile", "--target", target, "--outfile", output,
    "--production", "--splitting", "--define", `process.platform=${JSON.stringify(platform === "windows" ? "win32" : platform)}`,
    "--define", `process.arch=${JSON.stringify(arch)}`,
    ...exclude.flatMap((name) => ["--external", name]),
  ];
}

export function verifyWindowsBundle(inputs: Record<string, { imports: { path: string; original?: string }[] }>): void {
  const modules = Object.keys(inputs).map(path => path.replaceAll("\\", "/"));
  const references = Object.values(inputs).flatMap(input => input.imports.flatMap(item => [item.path, item.original ?? ""]));
  const forbidden = /(?:^|[\\/])(?:@opentui|tui-v2)(?:[\\/]|$)|(?:lib)?opentui\.dll/i;
  const leak = [...modules, ...references].find(path => forbidden.test(path));
  if (leak) throw new Error(`Windows build includes OpenTUI: ${leak}`);
  for (const entry of ["start-classic", "runtime-view"]) {
    const file = `src/classic/bootstrap/${entry}.tsx`;
    if (!modules.some(path => path.endsWith(file))) throw new Error(`Windows build missing ${file}`);
  }
}
