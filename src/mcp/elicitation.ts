import { McpTransportError } from "./transport.js";

const ELICITATION_METHOD = "elicitation/create";

export interface McpElicitationRequest {
  readonly toolName: string;
  readonly message: string;
  readonly requestedSchema: Readonly<Record<string, unknown>>;
  readonly signal?: AbortSignal | undefined;
}

export interface McpServerElicitationRequest extends McpElicitationRequest {
  readonly serverName: string;
}

export type McpElicitationResult =
  | { readonly action: "accept"; readonly content: Readonly<Record<string, unknown>> }
  | { readonly action: "decline" | "cancel" };

export type McpElicitationHandler = (request: McpElicitationRequest) => Promise<McpElicitationResult>;

export interface McpInputRequired {
  readonly requests: Readonly<Record<string, unknown>>;
  readonly requestState?: string | undefined;
}

export interface McpInputContext {
  readonly toolName: string;
  readonly signal?: AbortSignal | undefined;
  readonly elicit?: McpElicitationHandler | undefined;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readInputRequired(result: unknown): McpInputRequired | undefined {
  if (!isRecord(result) || result.resultType !== "input_required") return undefined;
  const requests = isRecord(result.inputRequests) ? result.inputRequests : {};
  const requestState = typeof result.requestState === "string" ? result.requestState : undefined;
  if (!Object.keys(requests).length && requestState === undefined) {
    throw new McpTransportError("protocol", "MCP server asked for input without describing it.");
  }
  return { requests, ...(requestState !== undefined ? { requestState } : {}) };
}

function readForm(request: unknown, context: McpInputContext): McpElicitationRequest {
  const params = isRecord(request) && request.method === ELICITATION_METHOD ? request.params : undefined;
  if (!isRecord(params) || (params.mode ?? "form") !== "form" || !isRecord(params.requestedSchema)) {
    throw new McpTransportError("protocol", "MCP server requested a kind of input clai does not support.");
  }
  return {
    toolName: context.toolName,
    message: typeof params.message === "string" ? params.message : "",
    requestedSchema: params.requestedSchema,
    ...(context.signal ? { signal: context.signal } : {}),
  };
}

export async function answerInputRequired(
  pending: McpInputRequired,
  context: McpInputContext,
): Promise<Record<string, unknown>> {
  const answers: Record<string, McpElicitationResult> = {};
  for (const [key, request] of Object.entries(pending.requests)) {
    const form = readForm(request, context);
    if (!context.elicit) {
      throw new McpTransportError("protocol", `MCP tool ${context.toolName} needs your approval in an interactive clai session.`);
    }
    answers[key] = await context.elicit(form);
    context.signal?.throwIfAborted();
  }
  return {
    ...(pending.requestState !== undefined ? { requestState: pending.requestState } : {}),
    ...(Object.keys(answers).length ? { inputResponses: answers } : {}),
  };
}
