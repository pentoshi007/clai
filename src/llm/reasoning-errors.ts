const MISSING_REASONING_CONTENT_RE =
  /reasoning[_ ]?(?:content|text).*(?:must be )?(?:passed|sent|included|provided)\s*back|missing\s+(?:(?:required\s+)?(?:parameter|field)\s*:\s*["'`]?(?:[\w-]+(?:\[\d+\])?\.)*)?reasoning[_ ]?(?:content|text)|reasoning[_ ]?(?:content|text)\s+is\s+required/i;

const INVALID_REASONING_CONTENT_RE =
  /(?:reasoning[_ ]?(?:content|text)|thinking\s+(?:block|signature)s?|thought[_ ]?signature|signature).{0,120}(?:invalid|expired|mismatch|does not match|verification failed|failed verification|cannot be verified|not authentic|authentic continuation)|(?:invalid|expired|mismatch|does not match|verification failed|failed verification|cannot be verified|not authentic).{0,120}(?:reasoning[_ ]?(?:content|text)|thinking\s+(?:block|signature)s?|thought[_ ]?signature|signature)/i;

function errorStatus(error: unknown): number | undefined {
  if (!error || typeof error !== "object" || !("status" in error)) return undefined;
  const status = Number((error as { status?: number }).status);
  return Number.isFinite(status) ? status : undefined;
}

function errorHaystack(error: unknown): string {
  const body =
    error && typeof error === "object" && "body" in error
      ? String((error as { body?: string }).body ?? "")
      : "";
  const message = error instanceof Error ? error.message : String(error);
  return `${message}\n${body}`;
}

const CONTENT_POLICY_RE =
  /content[_ -]?(?:filter(?:ed|ing)?|moderation)|(?:safety|content)[_ -]?(?:policy|guardrail)[^\n]{0,40}(?:block|filter|refus|violat)|(?:block|filter|refus|violat)[^\n]{0,40}(?:safety|content)[_ -]?(?:policy|guardrail)|(?:non-success stop reason|finish reason):\s*refusal/i;

export function isContentPolicyError(error: unknown): boolean {
  return CONTENT_POLICY_RE.test(errorHaystack(error));
}

export function isMissingReasoningContentError(error: unknown): boolean {
  const status = errorStatus(error);
  if (status !== undefined && status !== 400 && status !== 422) return false;
  return MISSING_REASONING_CONTENT_RE.test(errorHaystack(error));
}

export function isInvalidReasoningContentError(error: unknown): boolean {
  const status = errorStatus(error);
  if (status !== undefined && status !== 400 && status !== 422) return false;
  if (isMissingReasoningContentError(error)) return false;
  const text = errorHaystack(error);
  return /\binvalid_encrypted_content\b|could not decrypt the provided encrypted_content|encrypted[_ ]content.{0,160}(?:could not be verified|cannot be verified|could not be decrypted|could not be parsed)/i.test(text)
    || INVALID_REASONING_CONTENT_RE.test(text);
}

export function mentionsReasoning(error: unknown): boolean {
  return /chat_template_kwargs|enable_thinking|clear_thinking|reasoning_effort|reasoning_budget|reasoning[_ ]?(?:content|text)|additionalmodelrequestfields|output_config|思考|推理|\breasoning\b|\bthinking\b/i.test(
    errorHaystack(error),
  );
}

const REASONING_KNOB_REJECTION_RE =
  /(?:additionalmodelrequestfields|output_config|reasoning|thinking)[^\n]{0,80}not supported/i;

export function isReasoningKnobRejection(error: unknown): boolean {
  const status = errorStatus(error);
  if (status !== 400 && status !== 422) return false;
  return REASONING_KNOB_REJECTION_RE.test(errorHaystack(error));
}

export function isUnattributableRequestBodyError(error: unknown): boolean {
  const status = errorStatus(error);
  if (status !== 400 && status !== 422) return false;
  if (isContentPolicyError(error)) return false;
  if (isReasoningKnobRejection(error)) return true;
  return !mentionsReasoning(error);
}

const IN_BAND_BAD_REQUEST_RE =
  /bad[_ ]?request|invalid[_ ]?request|invalid[_ ]?parameter|parameter is invalid|unsupported[_ ]?parameter|extra inputs are not permitted/i;

export function inBandBadRequestStatus(frame: unknown): number | undefined {
  const text =
    typeof frame === "string"
      ? frame
      : frame && typeof frame === "object"
        ? [
            (frame as { type?: unknown }).type,
            (frame as { code?: unknown }).code,
            (frame as { message?: unknown }).message,
          ]
            .filter((part) => typeof part === "string")
            .join(" ")
        : "";
  return IN_BAND_BAD_REQUEST_RE.test(text) ? 400 : undefined;
}
