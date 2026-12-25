export type WindowsConsoleInput = "vt" | "legacy";

type Version = readonly [major: number, minor: number, patch: number];

const BUN_VT_INPUT: Version = [1, 2, 23];
const NODE_VT_INPUT_BY_LINE: Readonly<Record<number, Version>> = { 22: [22, 17, 0] };
const NODE_VT_INPUT: Version = [24, 2, 0];

function parseVersion(version: string): Version {
  const [major = 0, minor = 0, patch = 0] = version.split(".").map((part) => Number.parseInt(part, 10) || 0);
  return [major, minor, patch];
}

function atLeast(version: Version, minimum: Version): boolean {
  const index = version.findIndex((part, position) => part !== minimum[position]);
  return index < 0 || version[index]! > minimum[index]!;
}

function emitsVtInput(versions: Readonly<Record<string, string | undefined>>): boolean {
  if (versions.bun) return atLeast(parseVersion(versions.bun), BUN_VT_INPUT);
  const node = parseVersion(versions.node ?? "");
  return atLeast(node, NODE_VT_INPUT_BY_LINE[node[0]] ?? NODE_VT_INPUT);
}

export function windowsConsoleInput(
  platform: string = process.platform,
  versions: Readonly<Record<string, string | undefined>> = process.versions,
): WindowsConsoleInput | undefined {
  if (platform !== "win32") return undefined;
  return emitsVtInput(versions) ? "vt" : "legacy";
}
