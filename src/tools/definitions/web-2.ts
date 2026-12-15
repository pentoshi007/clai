import type { ToolDefinition } from "../../types.js";
import { def } from "./define.js";
import { fetchOptions } from "./fetch-options.js";

export const TOOL_DEFINITIONS_WEB_2: ToolDefinition[] = [
  def(
    "web.search",
    "Search the web for current information. Use for volatile facts and research.",
    {
      type: "object",
      properties: {
        query: { type: "string" },
        maxResults: { type: "integer" },
        fetchTop: {
          type: "integer",
          description: "Fetch top N pages (0-3)",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
    { readOnly: true, askMode: true },
  ),
  def(
    "web.fetch",
    "Read a public page. Start with url alone: complete readable text inline, or a searchable file for oversized results when allowed. Search that path with fs.read pattern/context instead of refetching. Use limits only for intentional selections.",
    {
      type: "object",
      properties: {
        ...fetchOptions,
        includeHeaders: { type: "boolean" },
        includeTls: { type: "boolean" },
        includeTiming: { type: "boolean" },
        includeRedirectChain: { type: "boolean" },
        responseMode: {
          type: "string",
          enum: ["readable", "raw"],
          description: "Readable text (default) or raw response source. Neither executes page JavaScript.",
        },
        redactSensitive: { type: "boolean" },
      },
      required: ["url"],
      additionalProperties: false,
    },
    { readOnly: true, askMode: true },
  ),
];
