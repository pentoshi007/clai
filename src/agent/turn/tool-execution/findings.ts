import { loadFindings, saveFinding } from "../../../store/findings.js";
import {
  findingCategories, findingDetails, findingNumber, findingTitle, sessionFindingId, type Finding, type Findings,
} from "../../../store/finding-record.js";
import type { ToolCall, ToolResult } from "../../../types.js";

function label(entry: Finding): string {
  return `${findingNumber(entry.id)} [${entry.category}] ${findingTitle(entry)}`;
}

function list(board: Findings, args: ToolCall["args"]): string {
  if (args.id !== undefined) {
    const id = sessionFindingId(args.id);
    const entry = board.entries.find(item => item.id === id);
    if (!entry) throw new Error("Unknown finding id.");
    return `${label(entry)}\n${findingDetails(entry)}`;
  }
  const offset = args.offset ?? 0;
  if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0) throw new Error("Invalid offset.");
  const page = board.entries.slice(offset, offset + 25);
  const lines = page.map((entry, i) => `${offset + i + 1}. ${label(entry)}`);
  const next = offset + page.length;
  if (next < board.entries.length) lines.push(`nextOffset: ${next}`);
  return lines.join("\n") || "No entries.";
}

export async function runFindingsTool(sessionId: string, call: ToolCall, noHistory = false): Promise<ToolResult> {
  try {
    if (call.name === "findings.list") return { ok: true, output: list(await loadFindings(sessionId, noHistory), call.args) };
    const { board, warning } = await saveFinding(sessionId, call.name, call.args, noHistory);
    const id = call.args.id === undefined ? `f${board.entries.length}` : sessionFindingId(call.args.id);
    const position = board.entries.findIndex(entry => entry.id === id) + 1;
    const entry = board.entries[position - 1]!;
    const saved = `#${position}/${board.entries.length} ${label(entry)}`;
    return { ok: true, output: warning ? `${saved}\n${warning}` : saved };
  } catch (error) {
    const output = error instanceof Error ? error.message : "Could not access session findings.";
    return { ok: false, exitCode: 1, output };
  }
}

export async function findingsIndex(sessionId: string, noHistory = false): Promise<string | undefined> {
  try {
    const { entries, revision } = await loadFindings(sessionId, noHistory);
    if (!entries.length) return undefined;
    const counts = findingCategories.map(key => `${key}: ${entries.filter(entry => entry.category === key).length}`);
    return `SESSION FINDINGS INDEX\n${entries.length} recorded (${counts.join(", ")}) · revision ${revision}. Use findings.list for current order and details.`;
  } catch {
    return "SESSION FINDINGS INDEX\nStorage unavailable. Do not assume records are empty or saved.";
  }
}
