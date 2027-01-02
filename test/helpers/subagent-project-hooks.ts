import { afterAll } from "vitest";
import { createSubagentProject } from "./subagent-project.js";

export function useSubagentProject(): string {
  const project = createSubagentProject();
  afterAll(project.dispose);
  return project.cwd;
}
