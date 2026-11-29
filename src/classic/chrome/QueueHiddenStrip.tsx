import type { ReactNode } from "react";
import { BlockRows } from "../feed/Feed.js";
import { queueHiddenRow, queueHiddenVisible, type QueueHiddenViewInput } from "./queue-hidden-row.js";

export function QueueHiddenStrip(props: QueueHiddenViewInput): ReactNode {
  if (!queueHiddenVisible(props)) return null;
  return <BlockRows id="queue-hidden" lines={[queueHiddenRow(props)]} />;
}
