/** @jsxImportSource @opentui/react */

import { useMemo, type ReactNode } from "react";
import { useTerminalDimensionsContext } from "../../hooks/terminal-dimensions.js";
import type { AppServices } from "../../../ui-core/bootstrap/composition-root.js";
import { useSessionField } from "../../../ui-core/react/use-transcript-meta.js";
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

  const mode = useSessionField(services.session, state => state.mode);
  const identity = useSessionField(services.session, state => state.identity);
  const selectedProvider = useSessionField(services.session, state => state.provider);
  const selectedModel = useSessionField(services.session, state => state.model);
  const thinking = useSessionField(services.session, state => state.thinking);
  const cfg = getConfig();
  const permissions = cfg.permissions ?? DEFAULT_PERMISSION_MODE;
  const version = getCurrentVersion();
  const workdir = displayWorkdir(safeCwd());

  const provider = selectedProvider ?? cfg.defaultProvider;
  const model = selectedModel ?? getProviderModel(provider);
  const variant = effectiveThinkingEffort(provider, model, thinking) ?? "off";
  const ultra = thinking.enabled && thinking.ultra === true;

  const lines = useMemo(
    () =>
      renderIntroHeaderLines({
        width,
        version,
        mode,
        provider,
        model,
        permissions,
        workdir,
        variant,
        ultra,
        theme,
        identity,
      }).map((line) => ansiToStyledText(line.length === 0 ? " " : line)),
    [
      theme,
      identity,
      width,
      version,
      mode,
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
