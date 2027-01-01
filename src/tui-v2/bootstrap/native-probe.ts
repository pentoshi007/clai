import { resolveRenderLib } from "@opentui/core";
import { openTuiFailureReason } from "../../os/bun-runtime.js";

export function probeOpenTuiNative(): string | undefined {
  try {
    resolveRenderLib();
    return undefined;
  } catch (error) {
    return openTuiFailureReason(error);
  }
}
