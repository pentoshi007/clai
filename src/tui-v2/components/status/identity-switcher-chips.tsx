/** @jsxImportSource @opentui/react */

import { useState, type ReactNode } from "react";
import { TextAttributes } from "@opentui/core";
import type { Identity } from "../../../identity.js";
import { switchIdentity } from "../../../ui-core/commands/identity-commands.js";
import { useServices } from "../../../ui-core/react/providers.js";
import type { Theme } from "../../../ui-core/rendering/theme.js";
import {
  IDENTITY_SWITCHER_WIDE_COLUMNS,
  identityStatusBadge,
  identitySwitcherPills,
  type IdentitySwitcherPill,
} from "../../../ui-core/rendering/identity-switcher.js";
import { statusDensityForWidth } from "../../../ui-core/rendering/status-segments.js";
import { bgColor } from "../../rendering/terminal-color.js";

interface IdentityPillProps {
  readonly pill: IdentitySwitcherPill;
  readonly theme: Theme;
}

function IdentityPill({ pill, theme }: IdentityPillProps): ReactNode {
  const services = useServices();
  const [hovered, setHovered] = useState(false);
  const active = pill.active;
  const background = active ? theme.chipTeal : hovered ? theme.selection : theme.background;
  const foreground = active || hovered ? theme.white : theme.muted;
  return (
    <box
      onMouseOver={() => setHovered(true)}
      onMouseOut={() => setHovered(false)}
      onMouseDown={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!active) switchIdentity(services, pill.identity);
      }}
      style={{
        flexDirection: "row",
        alignItems: "center",
        flexShrink: 0,
        backgroundColor: bgColor(background),
        paddingLeft: 1,
        paddingRight: 1,
      }}
    >
      <text
        selectable={false}
        content={pill.text}
        style={{
          fg: foreground,
          bg: bgColor(background),
          attributes: active ? TextAttributes.BOLD : TextAttributes.NONE,
        }}
      />
    </box>
  );
}

export function IdentitySwitcherChips(props: {
  readonly identity: Identity;
  readonly theme: Theme;
  readonly width: number;
}): ReactNode {
  const services = useServices();
  const pills = identitySwitcherPills(props.identity, {
    compact: props.width < IDENTITY_SWITCHER_WIDE_COLUMNS,
    unicode: services.capabilities.unicode,
  });
  return (
    <box
      style={{
        flexDirection: "row",
        alignItems: "center",
        flexShrink: 0,
        backgroundColor: bgColor(props.theme.background),
        paddingRight: 1,
      }}
    >
      {pills.map((pill) => (
        <IdentityPill key={pill.identity} pill={pill} theme={props.theme} />
      ))}
    </box>
  );
}

export function IdentityStatusChip(props: {
  readonly identity: Identity;
  readonly theme: Theme;
  readonly width: number;
}): ReactNode {
  const services = useServices();
  const badge = identityStatusBadge(
    props.identity,
    statusDensityForWidth(props.width),
    services.capabilities.unicode,
  );
  if (!badge) return null;
  if (!badge.solid) {
    return (
      <box
        style={{
          flexDirection: "row",
          alignItems: "center",
          flexShrink: 0,
          paddingRight: 1,
        }}
      >
        <text
          selectable={false}
          content={badge.text}
          style={{ fg: props.theme.aqua, attributes: TextAttributes.BOLD }}
        />
      </box>
    );
  }
  return (
    <box
      style={{
        flexDirection: "row",
        alignItems: "center",
        flexShrink: 0,
        backgroundColor: bgColor(props.theme.chipTeal),
        paddingLeft: 1,
        paddingRight: 1,
        marginRight: 1,
      }}
    >
      <text
        selectable={false}
        content={badge.text}
        style={{ fg: props.theme.white, attributes: TextAttributes.BOLD }}
      />
    </box>
  );
}
