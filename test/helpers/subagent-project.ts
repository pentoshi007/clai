import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function createSubagentProject() {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "clai-subagent-project-")));
  return { cwd, dispose: () => rmSync(cwd, { recursive: true, force: true }) };
}
