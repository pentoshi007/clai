export type FollowUpMode = "steer" | "queue";

export function otherFollowUpMode(mode: FollowUpMode): FollowUpMode {
  return mode === "steer" ? "queue" : "steer";
}
