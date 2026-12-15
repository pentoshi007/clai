import { FETCH_TIMEOUT_MS, MAX_FETCH_TIMEOUT_MS, MAX_MAX_BYTES, MIN_FETCH_TIMEOUT_MS, MIN_MAX_BYTES } from "../web/types.js";

export const fetchOptions = {
  url: { type: "string" },
  maxBytes: {
    type: "integer", minimum: MIN_MAX_BYTES, maximum: MAX_MAX_BYTES,
    description: "Optional: deliberately stop capture after this many decoded body bytes. Omit for a complete first fetch.",
  },
  timeoutMs: {
    type: "integer", minimum: MIN_FETCH_TIMEOUT_MS, maximum: MAX_FETCH_TIMEOUT_MS,
    description: `Request timeout in milliseconds (default ${FETCH_TIMEOUT_MS})`,
  },
  responsePart: {
    type: "string", enum: ["full", "headers", "body"],
    description: "Full result (default), headers/status only without downloading the body, or body only.",
  },
  topLines: {
    type: "integer", minimum: 0,
    description: "Only the first N rendered lines of a known response. Combine with bottomLines for both ends.",
  },
  bottomLines: {
    type: "integer", minimum: 0,
    description: "Only the last N rendered lines of a known response.",
  },
  maxOutputBytes: {
    type: "integer", minimum: 0,
    description: "Optional strict UTF-8 byte ceiling after rendering and line selection. Does not limit capture.",
  },
};
