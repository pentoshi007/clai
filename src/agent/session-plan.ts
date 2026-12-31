import { loadPlan, type SessionPlan } from "../store/plan.js";
import type { SessionPolicy } from "./session-policy.js";

export async function loadSessionPlan(session: SessionPolicy): Promise<SessionPlan | undefined> {
  if (session.identity === "hacker") return undefined;
  return loadPlan(session.sessionId);
}
