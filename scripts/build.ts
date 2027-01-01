import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { execa } from "execa";
import { parseReleaseTarget, releaseTargets, targetBuildConfig, targetNativePackages, verifyTargetBundle, type ReleaseTarget } from "./release-targets.js";

async function buildTarget(target: ReleaseTarget, output: string): Promise<void> {
  const staging = await mkdtemp(join(dirname(output), ".build-"));
  const binary = join(staging, basename(output));
  const origin = process.cwd();
  try {
    process.chdir(staging);
    const result = await Bun.build(targetBuildConfig(target, binary));
    verifyTargetBundle(target, result.metafile.inputs);
    await rename(binary, output);
    console.log(`Verified ${target} bundle`);
  } finally {
    process.chdir(origin);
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
  const output = resolve(values.outdir, `clai-${target}${target.includes("windows") ? ".exe" : ""}`);
  console.log(`Building ${output}`);
  await buildTarget(target, output);
}
