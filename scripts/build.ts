import { mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { execa } from "execa";
import { parseReleaseTarget, releaseTargets, targetBuildArguments, targetNativePackages, verifyWindowsBundle, type ReleaseTarget } from "./release-targets.js";

async function buildWindows(target: ReleaseTarget, output: string): Promise<void> {
  const staging = await mkdtemp(join(dirname(output), ".windows-"));
  const binary = join(staging, basename(output));
  const metadata = join(staging, "bundle.json");
  try {
    const args = targetBuildArguments(target, binary);
    await execa(process.execPath, [...args, `--metafile=${metadata}`], { stdio: "inherit" });
    const graph = JSON.parse(await readFile(metadata, "utf8"));
    verifyWindowsBundle(graph.inputs);
    await rename(binary, output);
    console.log(`Verified Classic-only Windows bundle: ${target}`);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

const { values } = parseArgs({ options: { target: { type: "string", multiple: true }, outdir: { type: "string", default: "release" } } });
const targets = [...new Set((values.target ?? releaseTargets).map(parseReleaseTarget))];
const packages = [...new Set(targets.flatMap(targetNativePackages))];
await execa("node", ["--import", "tsx", "scripts/embed-skills.ts"], { stdio: "inherit" });
if (packages.length > 0) {
  await execa("node", ["scripts/install-opentui-platforms.mjs", ...packages], { stdio: "inherit" });
}
await mkdir(values.outdir, { recursive: true });
for (const target of targets) {
  const windows = target.includes("windows");
  const output = join(values.outdir, `clai-${target}${windows ? ".exe" : ""}`);
  console.log(`Building ${output}`);
  if (windows) await buildWindows(target, output);
  else await execa(process.execPath, targetBuildArguments(target, output), { stdio: "inherit" });
}
