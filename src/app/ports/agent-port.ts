import type {
  ChatImage,
  ChatMessage,
  Mode,
  ProviderId,
  ReasoningPreference,
  SuccessfulRequestSnapshot,
} from "../../types.js";
import type { Attachment } from "../../ui/mentions.js";
import type { AgentEvent } from "../../agent/events.js";
import type { SessionPolicy } from "../../agent/session-policy.js";
import type { ConfirmationPort } from "./confirm-port.js";
import type { SecretPort } from "./secret-port.js";
import type { QuestionPort } from "./question-port.js";
import type { TurnOutcome } from "../../agent/turn-outcome.js";
import type { SteerInbox } from "../../agent/turn/steering.js";
import type { PreviousTurnSignal } from "../../agent/continue-orient.js";
import type { Identity } from "../../identity.js";

export interface RunTurnRequest {
  readonly prompt: string;
  readonly thinking?: ReasoningPreference | undefined;
  readonly displayPrompt?: string | null | undefined;
  readonly mode: Mode;
  readonly identity?: Identity | undefined;
  readonly provider?: ProviderId | undefined;
  readonly model?: string | undefined;
  readonly history?: readonly ChatMessage[] | undefined;
  readonly attachments?: readonly Attachment[] | undefined;
  readonly images?: readonly ChatImage[] | undefined;
  readonly visionProven?: boolean | undefined;
  readonly autoConfirm?: boolean | undefined;
  readonly maxSteps?: number | undefined;
  readonly previousTurn?: PreviousTurnSignal | undefined;
  readonly previousSuccessfulRequest?: SuccessfulRequestSnapshot | undefined;
  readonly steering?: SteerInbox | undefined;
  readonly providerReportedContextTokens?: number | undefined;
  readonly contextLimitTokens?: number | undefined;
  readonly getContextLimitTokens?: (
    provider: ProviderId | undefined,
    model: string | undefined,
  ) => number | undefined;
}

export type { PreviousTurnSignal } from "../../agent/continue-orient.js";

export interface RunTurnHandlers {
  readonly onEvent: (event: AgentEvent) => void;
  readonly onMessages?: ((messages: ChatMessage[]) => void) | undefined;
  readonly onSuccessfulRequest?:
    | ((snapshot: SuccessfulRequestSnapshot) => void)
    | undefined;
  readonly onRequestSnapshotInvalidated?: (() => void) | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly confirm?: ConfirmationPort | undefined;
  readonly requestSecret?: SecretPort["request"] | undefined;
  readonly askUser?: QuestionPort["ask"] | undefined;
  readonly session?: SessionPolicy | undefined;
}

export type AgentRequestPrefix = Pick<SuccessfulRequestSnapshot, "tools" | "thinking"> & {
  readonly systemPrompt: string;
};

export interface AgentPort {
  readonly reportsModelSubmission?: boolean;
  requestPrefix?(
    target: Pick<RunTurnRequest, "mode" | "contextLimitTokens" | "thinking" | "identity"> & { provider: ProviderId; model: string },
    session: SessionPolicy,
  ): AgentRequestPrefix;
  runTurn(request: RunTurnRequest, handlers: RunTurnHandlers): Promise<TurnOutcome>;
}
