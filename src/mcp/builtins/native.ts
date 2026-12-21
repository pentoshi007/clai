import { chmod, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { downloadFile } from "../../rea/download.js";
import { extractVerifiedZipBinary } from "../../tools/rtk/archive.js";
import { cachePath, ensureDirectory, fileDigest } from "./cache.js";

const CAIDO = "v4.8.0";
const GECKO = "v0.37.1";
const caidoChecksums = {
  "darwin-amd64": "aa56ac0866a7aa388c63866e222c0136347a2153e4e5112bce5c3fa476c81fee",
  "darwin-arm64": "b5a6d0b02650dd0608001f43b586476dfb4df1b6ae8dc10781cace8d91f7784f",
  "linux-amd64": "3ada8154fbeba24b78f8ccc7fe78150363e843474961daf28880cca8252e2e6f",
  "linux-arm64": "dcb2cc1bee077ee5db8e0fd5e8d79b7a1a973f02bfc0ce35633b6016a7a00d8d",
  "windows-amd64": "6170a478874b72b14890cc73748e88efa464b04dbafe2aa1f8286e680b4e1b68",
  "windows-arm64": "2b3f0153b0143982abf6e5f7ab65096e68384274f5225ad5ca6064cf9e546bcb",
};

const geckoReleases = {
  macos: {
    sha256: "d02b3f7003f999caf90974a2ef5da0286c05d01cee19112c86846d759fdba4f5",
    binary: "5d82307edc8549124bd4e7b6f275e1228e0a530e5abbfb294be3f310486561a4",
  },
  linux64: {
    sha256: "e815130ea95983e162ae91843b48d3a3ce991735635fce83a647afde21e09f7e",
    binary: "f831b7e61454804e8a307edd951bf8a5f373efe3f718e75454a6485a51f6e39f",
  },
  "linux-aarch64": {
    sha256: "8fd90b951422fbad5b56539fb344dff66eb3f986d615d8d6fde9f1f62dad610c",
    binary: "aed949129c68c12ff52db53eab4a260bc865b63080c050342fb8dc6dd6e684ee",
  },
  win64: {
    sha256: "dfed9315abe8d2fbc1b6161a2ee8002452e79cf05ee92fdc653a4e26bc35edd8",
    binary: "e95b4eac7960ffcd5acbfd92bb7d49d48f99c1d01a20ddd297fef8c80821020d",
  },
  "win-aarch64": {
    sha256: "30889cca635b794b327a59664ac9657bc338e62e1c66d01e40a8c422ff524057",
    binary: "c23588e6a4a0f64ddd359667d848feb749ace5532af79d28345d259599025f0c",
  },
};

function driverAsset(platform: "darwin" | "win32" | "linux", arch: "x64" | "arm64") {
  const windows = platform === "win32";
  const os = windows ? "win" : "linux";
  const cpu = arch === "x64" ? "64" : "-aarch64";
  const target = platform === "darwin" ? "macos" : `${os}${cpu}` as const;
  const file = `geckodriver-${GECKO}-${target}.${windows ? "zip" : "tar.gz"}`;
  const url = `https://github.com/mozilla/geckodriver/releases/download/${GECKO}/${file}`;
  const name = windows ? "geckodriver.exe" : "geckodriver";
  return { name, url, ...geckoReleases[target], version: GECKO };
}

export function nativeAsset(tool: "caido" | "geckodriver", platform: NodeJS.Platform, arch: string) {
  if ((platform !== "darwin" && platform !== "linux" && platform !== "win32") || (arch !== "x64" && arch !== "arm64")) {
    throw new Error(`No bundled ${tool} release for ${platform}/${arch}.`);
  }
  if (tool === "geckodriver") return driverAsset(platform, arch);
  const suffix = platform === "win32" ? ".exe" : "";
  const target = `${platform === "win32" ? "windows" : platform}-${arch === "x64" ? "amd64" : "arm64"}` as const;
  const name = `caido-mcp-server${suffix}`;
  const file = `caido-mcp-server-${target}${suffix}`;
  const sha256 = caidoChecksums[target];
  const url = `https://github.com/c0tton-fluff/caido-mcp-server/releases/download/${CAIDO}/${file}`;
  return { name, url, sha256, binary: sha256, version: CAIDO };
}

async function unpackDriver(archive: string, directory: string, name: string): Promise<void> {
  if (name.endsWith(".exe")) {
    await extractVerifiedZipBinary(await readFile(archive), directory, name);
  } else {
    const { extract } = await import("tar");
    await extract({
      file: archive, cwd: directory, strict: true, preserveOwner: false,
      filter: (path, entry) => path === name && "type" in entry && entry.type === "File" && entry.size < 32 * 1024 * 1024,
    });
  }
  await rm(archive);
}

export async function nativeBinary(tool: "caido" | "geckodriver", signal: AbortSignal): Promise<string> {
  const asset = nativeAsset(tool, process.platform, process.arch);
  const root = cachePath(`${tool}-${asset.version}-${process.platform}-${process.arch}`);
  const executable = (directory: string) => join(directory, asset.name);
  const ready = async (directory: string) => await fileDigest(executable(directory)) === asset.binary;
  await ensureDirectory(root, ready, async (directory) => {
    const target = tool === "caido" ? executable(directory) : join(directory, "archive");
    await downloadFile(asset.url, target, {
      hosts: ["github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"],
      maxBytes: 32 * 1024 * 1024, sha256: asset.sha256, signal,
      headers: { "User-Agent": "clai-mcp-installer" },
    });
    if (tool === "geckodriver") await unpackDriver(target, directory, asset.name);
  }, signal);
  const path = executable(root);
  if (process.platform !== "win32") await chmod(path, 0o700);
  return path;
}
