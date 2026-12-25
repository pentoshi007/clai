import { displayMcpConfigPath, findMcpConfigProblem, repairMcpConfig, setAsideMcpConfig, type McpConfigError } from "../../mcp/config-file.js";
import type { AppServices } from "../bootstrap/composition-root.js";
import { chooseMcpOption } from "./mcp-inputs.js";

async function editConfig(services: AppServices, path: string, shown: string, broken: string, problem: McpConfigError): Promise<boolean> {
  let draft = broken;
  let message = problem.message;
  while (true) {
    const edited = await services.overlay.openTextEditor({
      title: `Fix ${shown}`, prompt: message, initialValue: draft, preserveTabs: true, submitLabel: "save",
    });
    if (edited === undefined) return false;
    try {
      await repairMcpConfig(path, broken, edited);
      return true;
    } catch (error) {
      draft = edited;
      message = error instanceof Error ? error.message : String(error);
    }
  }
}

export async function ensureUsableMcpConfig(services: AppServices, path: string): Promise<boolean> {
  const shown = displayMcpConfigPath(path, services.mcp.inputs.workspaceFolder);
  while (true) {
    const problem = await findMcpConfigProblem(path);
    if (!problem) return true;
    if (problem.text === undefined) throw new Error(`${shown} · ${problem.message}`);
    const choice = await chooseMcpOption(services, `${shown} is damaged, so clai cannot save servers to it.\n${problem.message}`, [
      { label: "Fix it here", description: "Opens the file so you can correct it" },
      { label: "Start a new file", description: "Keeps the damaged file next to it as a backup" },
    ]);
    if (!choice) return false;
    if (choice === "Start a new file") {
      const backup = await setAsideMcpConfig(path);
      services.session.notice("info", `kept the damaged file as ${displayMcpConfigPath(backup, services.mcp.inputs.workspaceFolder)}`);
      return true;
    }
    if (await editConfig(services, path, shown, problem.text, problem)) return true;
  }
}

export async function repairMcpConfigFile(services: AppServices, path: string): Promise<void> {
  if (!await ensureUsableMcpConfig(services, path)) return;
  const { snapshot } = await services.mcp.refresh();
  const ready = snapshot.statuses.filter(({ status }) => status === "ready").length;
  services.session.notice("info", `${displayMcpConfigPath(path, services.mcp.inputs.workspaceFolder)} is readable again · ${ready}/${snapshot.statuses.length} servers live`);
}
