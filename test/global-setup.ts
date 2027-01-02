import { readdirSync, statSync, type Dirent } from "node:fs";
import { join, relative } from "node:path";

const ORCHESTRATION_DIR = join(process.cwd(), ".clai-orchestration");

function entriesOf(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function stamp(path: string): string {
  const stat = statSync(path);
  return `${stat.size}:${stat.mtimeMs}`;
}

function listFiles(dir: string, files: Map<string, string>): Map<string, string> {
  for (const entry of entriesOf(dir)) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) listFiles(path, files);
    else files.set(relative(ORCHESTRATION_DIR, path), stamp(path));
  }
  return files;
}

function changedFiles(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): string[] {
  const names = new Set([...before.keys(), ...after.keys()]);
  return [...names].filter((name) => before.get(name) !== after.get(name)).sort();
}

export default function setup(): () => void {
  const before = listFiles(ORCHESTRATION_DIR, new Map());
  return () => {
    const changed = changedFiles(before, listFiles(ORCHESTRATION_DIR, new Map()));
    if (!changed.length) return;
    process.exitCode = 1;
    throw new Error(
      `Tests changed ${ORCHESTRATION_DIR} (${changed.join(", ")}). ` +
        "Start subagents in a temporary project (test/helpers/subagent-project.ts), not in process.cwd().",
    );
  };
}
