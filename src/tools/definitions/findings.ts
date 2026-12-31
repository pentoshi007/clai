import { def } from "./define.js";

const id = { type: "string", description: "Stable session id, e.g. f2." };
const position = { type: "integer", minimum: 1, description: "One-based submission position; omit for automatic ranking." };
const fields = {
  title: { type: "string", minLength: 1, maxLength: 200 },
  cvss: { type: "number", minimum: 0, maximum: 10, description: "One decimal. Severity follows CVSS bands." },
  description: { type: "string", maxLength: 4000 },
  impact: { type: "string", minLength: 1, maxLength: 2000 },
  evidence: { type: "string", minLength: 1, maxLength: 2000, description: "Verified proof or report reference, no secrets." },
  impactLevel: { type: "string", enum: ["limited", "moderate", "major", "severe"] },
  trivial: { type: "boolean" },
  payout: { type: "number", minimum: 0, description: "Published estimate in program currency, omit if unknown." },
  position,
};

export const FINDING_TOOLS = [
  def("findings.add", "Record a confirmed finding. Default order: severity, proven impact, payout, nontrivial first, CVSS.", {
    type: "object", properties: fields, required: ["title", "cvss", "impact", "evidence", "impactLevel", "trivial"], additionalProperties: false,
  }),
  def("findings.update", "Edit supplied fields by id; ranking changes reorder the entry unless position is set.", {
    type: "object", properties: { id, ...fields }, required: ["id"], additionalProperties: false,
  }),
  def("findings.move", "Move an existing entry without changing its id or details.", {
    type: "object", properties: { id, position }, required: ["id", "position"], additionalProperties: false,
  }),
  def("findings.list", "Read submission order or one entry's details by id.", {
    type: "object", properties: { id, offset: { type: "integer", minimum: 0 } }, additionalProperties: false,
  }, { readOnly: true }),
];

export const FINDING_TOOL_NAMES: ReadonlySet<string> = new Set(FINDING_TOOLS.map(tool => tool.name));
