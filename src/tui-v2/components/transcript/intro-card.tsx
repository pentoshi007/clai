/** @jsxImportSource @opentui/react */

import { useMemo, type ReactNode } from "react";
import { useTerminalDimensionsContext } from "../../hooks/terminal-dimensions.js";
import type { AppServices } from "../../../ui-core/bootstrap/composition-root.js";
import type { Theme } from "../../../ui-core/rendering/theme.js";
import { ansiToStyledText } from "../../rendering/ansi-to-styled.js";
import { displayWorkdir, renderIntroHeaderLines } from "../../../ui-core/rendering/intro-header.js";
import { getCurrentVersion } from "../../../commands/update.js";
import { getConfig, getProviderModel } from "../../../store/config.js";
import { effectiveThinkingEffort } from "../../../llm/capabilities.js";
import { safeCwd } from "../../../os/cwd.js";
import { DEFAULT_PERMISSION_MODE } from "../../../safety/permission-mode.js";

export interface IntroCardProps {
  readonly services: AppServices;
  readonly theme: Theme;
  readonly width?: number | undefined;
}

export function IntroCard(props: IntroCardProps): ReactNode {
  const { services, theme, width: widthProp } = props;
  const { width: termWidth } = useTerminalDimensionsContext();
  const width = widthProp ?? Math.max(56, termWidth - 4);

  const session = services.session.getState();
  const cfg = getConfig();
  const permissions = cfg.permissions ?? DEFAULT_PERMISSION_MODE;
  const version = getCurrentVersion();
  const workdir = displayWorkdir(safeCwd());

  const provider = session.provider ?? cfg.defaultProvider;
  const model = session.model ?? getProviderModel(provider);
  const variant = effectiveThinkingEffort(provider, model, session.thinking) ?? "off";
  const ultra = session.thinking.enabled && session.thinking.ultra === true;

  const lines = useMemo(
    () =>
      renderIntroHeaderLines({
        width,
        version,
        mode: session.mode,
        provider,
        model,
        permissions,
        workdir,
        variant,
        ultra,
        theme,
      }).map((line) => ansiToStyledText(line.length === 0 ? " " : line)),
    [
      theme,
      width,
      version,
      session.mode,
      provider,
      model,
      permissions,
      workdir,
      variant,
      ultra,
    ],
  );

  return (
    <box
      id="intro-card"
      style={{ flexDirection: "column", width: "100%", marginBottom: 1 }}
    >
      {lines.map((content, i) => (
        <text key={i} content={content} selectable />
      ))}
    </box>
  );
}
