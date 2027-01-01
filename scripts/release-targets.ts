import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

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

export const NATIVE_LIBRARY_NAMESPACE = "clai-native-library";

type BundleInputs = Record<string, { imports: { path: string; original?: string }[] }>;

interface NativeLibraryBuilder {
  onResolve(options: { filter: RegExp }, resolve: () => { path: string; namespace: string }): void;
  onLoad(options: { filter: RegExp; namespace: string }, load: () => { contents: string; loader: "js" }): void;
}

const root = fileURLToPath(new URL("..", import.meta.url));
const materializer = join(root, "src", "os", "opentui-native.ts");
const nativeFileNames: Record<string, string> = { darwin: "libopentui.dylib", linux: "libopentui.so" };
const developmentReact = /(?:^|[\\/])(?:react|react-dom|react-reconciler|scheduler)[\\/].*\.development\.js$|jsx-dev-runtime\.js$/;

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

export function nativeLibraryFile(target: ReleaseTarget): string {
  const [, platform, arch] = target.split("-");
  return join(root, "node_modules", "@opentui", `core-${platform}-${arch}`, nativeFileNames[platform]);
}

export function nativeLibraryModule(file: string, digest: string): string {
  return [
    `import embedded from ${JSON.stringify(file)} with { type: "file" };`,
    `import { stableOpenTuiLibrary } from ${JSON.stringify(materializer)};`,
    `export default stableOpenTuiLibrary(embedded, ${JSON.stringify(basename(file))}, ${JSON.stringify(digest)});`,
  ].join("\n");
}

function loadNativeLibraryModule(target: ReleaseTarget): { contents: string; loader: "js" } {
  const file = nativeLibraryFile(target);
  const digest = createHash("sha256").update(readFileSync(file)).digest("hex");
  return { contents: nativeLibraryModule(file, digest), loader: "js" };
}

function exactly(text: string): RegExp {
  return new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}$`);
}

export function stableNativeLibraryPlugin(target: ReleaseTarget) {
  const [specifier] = targetNativePackages(target);
  return {
    name: "clai-stable-native-library",
    setup(build: NativeLibraryBuilder) {
      build.onResolve({ filter: exactly(specifier) }, () => ({ path: specifier, namespace: NATIVE_LIBRARY_NAMESPACE }));
      build.onLoad({ filter: /.*/, namespace: NATIVE_LIBRARY_NAMESPACE }, () => loadNativeLibraryModule(target));
    },
  };
}

export function compileTarget(target: ReleaseTarget): string {
  return target.endsWith("-x64") ? `${target}-baseline` : target;
}

export function targetBuildConfig(target: ReleaseTarget, outfile: string) {
  const [, platform, arch] = target.split("-");
  const windows = platform === "windows";
  const keep = new Set(targetNativePackages(target));
  const excluded = [...nativePackages.filter((name) => !keep.has(name)), "react-devtools-core"];
  return {
    entrypoints: [join(root, "src", "index.ts")],
    target: "bun",
    compile: { target: compileTarget(target), outfile },
    splitting: true,
    minify: true,
    metafile: true,
    jsx: { development: false },
    define: {
      "process.env.NODE_ENV": JSON.stringify("production"),
      "process.platform": JSON.stringify(windows ? "win32" : platform),
      "process.arch": JSON.stringify(arch),
    },
    external: windows ? [...excluded, "@opentui/core", "@opentui/react"] : excluded,
    plugins: windows ? [] : [stableNativeLibraryPlugin(target)],
  };
}

export function verifyProductionBundle(inputs: BundleInputs): void {
  const development = Object.keys(inputs).find((path) => developmentReact.test(path));
  if (development) throw new Error(`Release bundle includes a development React build: ${development}`);
}

export function verifyStableNativeLibrary(target: ReleaseTarget, inputs: BundleInputs): void {
  const [specifier] = targetNativePackages(target);
  const modules = Object.keys(inputs).map((path) => path.replaceAll("\\", "/"));
  if (!modules.includes(`${NATIVE_LIBRARY_NAMESPACE}:${specifier}`)) {
    throw new Error(`${target} bundle does not load ${specifier} through the stable native library`);
  }
  const original = modules.find((path) => path.endsWith(`${specifier}/index.bun.js`));
  if (original) throw new Error(`${target} bundle still includes ${original}`);
}

export function verifyWindowsBundle(inputs: BundleInputs): void {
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

export function verifyTargetBundle(target: ReleaseTarget, inputs: BundleInputs): void {
  verifyProductionBundle(inputs);
  if (target.includes("windows")) verifyWindowsBundle(inputs);
  else verifyStableNativeLibrary(target, inputs);
}
