import type { ClipboardPort } from "../../app/ports/clipboard-port.js";
import { openSystemBrowser, systemBrowserAvailable } from "../../mcp/auth/loopback.js";
import type { SecretAction } from "../controllers/overlay-controller.js";

export interface LinkActionPorts {
  readonly clipboard: ClipboardPort;
  readonly notify: (message: string) => void;
}

export function linkActions(url: string, ports: LinkActionPorts): SecretAction[] {
  const run = (operation: Promise<void>, done: string, failed: string): void => {
    void operation.then(() => ports.notify(done), () => ports.notify(failed));
  };
  const copy: SecretAction = {
    chord: "ctrl+y",
    hint: "ctrl+Y copy link",
    run: () => run(ports.clipboard.writeText(url), "link copied", "could not copy the link"),
  };
  if (!systemBrowserAvailable()) return [copy];
  const open: SecretAction = {
    chord: "ctrl+o",
    hint: "ctrl+O open link",
    run: () => run(openSystemBrowser(url), "opened in your browser", "could not open a browser · copy the link instead"),
  };
  return [open, copy];
}
