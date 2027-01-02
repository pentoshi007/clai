import { def } from "./define.js";

const id = { type: "string", description: "Finding number, e.g. F02." };
const position = { type: "integer", minimum: 1, description: "One-based overall position within this category's range. Omit for automatic ranking." };
const fields = {
  category: { type: "string", enum: ["ready", "needs_work", "no_impact"], description: "Confirmed with impact, pending evidence or human help, or no verified impact, respectively." },
  duplicateRisk: { type: "string", enum: ["low", "medium", "high"] },
  easyToFind: { type: "boolean" },
  title: { type: "string", minLength: 1, maxLength: 200, description: "Short, clear issue and location, without the finding number." },
  cvss: { type: "number", minimum: 0, maximum: 10, description: "One decimal. Severity follows CVSS bands." },
  description: { type: "string", maxLength: 4000 },
  impact: { type: "string", minLength: 1, maxLength: 2000 },
  evidence: { type: "string", minLength: 1, maxLength: 2000, description: "Actual observation, proof, blocker or report reference, no secrets." },
  impactLevel: { type: "string", enum: ["limited", "moderate", "major", "severe"] },
  trivial: { type: "boolean" },
  payout: { type: "number", minimum: 0, description: "Published estimate in program currency, omit if unknown." },
  position,
};

export const FINDING_TOOLS = [
  def("findings.add", "Record each observed issue, including blocked, low-value or non-payable ones. Ready requires cvss, impact, impactLevel and trivial. Omit unknowns for other categories. Returns the finding number, e.g. F01.", {
    type: "object", properties: fields, required: ["title", "category", "evidence"], additionalProperties: false,
  }),
  def("findings.update", "Edit supplied fields by id; ranking changes reorder the entry unless position is set.", {
    type: "object", properties: { id, ...fields }, required: ["id"], additionalProperties: false,
  }),
  def("findings.move", "Move an existing entry without changing its id or details.", {
    type: "object", properties: { id, position }, required: ["id", "position"], additionalProperties: false,
  }),
  def("findings.list", "Read all categories in ranked order or one entry's details by id.", {
    type: "object", properties: { id, offset: { type: "integer", minimum: 0 } }, additionalProperties: false,
  }, { readOnly: true }),
];

export const FINDING_TOOL_NAMES: ReadonlySet<string> = new Set(FINDING_TOOLS.map(tool => tool.name));
