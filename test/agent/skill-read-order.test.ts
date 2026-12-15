import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import type { ChatMessage, NativeToolCall } from "../../src/types.js";
import type { SkillMeta } from "../../src/skills/types.js";
import { renderActiveSkills } from "../../src/skills/catalog.js";
import { compactMessages, compactMessagesWithSummary, isCompactionMemoryMessage } from "../../src/agent/context-manager.js";
import { liveSkillFiles } from "../../src/agent/context/compaction-skills.js";
import { hasOrphanToolMessages } from "../../src/agent/tool-history.js";
import { SkillReadOrder } from "../../src/agent/turn/loop/skill-read-order.js";

const root = join(tmpdir(), "example-skills");
const name = "document-layout";
const dir = join(root, name);
const file = join(dir, "SKILL.md");
const meta: SkillMeta = { name, file, root, dir, description: "Typeset documents", scope: "user", tool: "clai" };
const directories = new Map([[dir, meta]]);
const core = { id: "core", name: "skill.load", args: { name } };
const read = (id: string) => ({ id, name: "fs.read", args: { path: join(dir, "references", `${id}.md`) } });
const work = { id: "work", name: "fs.read", args: { path: join(root, "example.txt") } };
const doc = read("tables");
const second = read("fonts");
const body = "Start\n" + "layout\n".repeat(1500) + "MIDDLE OF CORE\n" + "more\n".repeat(1400) + "END OF CORE";
const guide = "tables\n".repeat(1100) + "MIDDLE OF TABLES\n" + "column\n".repeat(1200);
const toolBody = `skill: ${name} [user/clai]\nfile: ${file}\n\n---\n\n${body}`;
const summary = "## Active goal\nTypeset the manual.\n\n## Context gathered\nThe template and layout have been reviewed.\n\n## Current state and next steps\nApply the selected table layout and check the printed result.";
const prefix: ChatMessage[] = [{ role: "system", content: "Stable header" }, { role: "user", content: "Format the manual." }];

function pair(call: NativeToolCall, text: string, native = true): ChatMessage[] {
  const content = `Tool ${call.name} result (exit=0, ok=true):\n${text}`;
  if (native) return [
    { role: "assistant", content: "", toolCalls: [call] },
    { role: "tool", name: call.name, toolCallId: call.id, content, ok: true },
  ];
  return [
    { role: "assistant", content: `\`\`\`tool\n${JSON.stringify({ name: call.name, args: call.args })}\n\`\`\`` },
    { role: "tool", content },
  ];
}

it("defers work until explicitly requested cores and then reference batches have been seen", () => {
  const order = new SkillReadOrder(directories);
  const before = order.deferrals([work, doc, core], prefix);
  expect([...before.keys()]).toEqual([work, doc]);
  expect(order.deferrals([doc], prefix).get(doc)).toContain(`skill.load (${name})`);
  const loaded = [...prefix, ...pair(core, toolBody)];
  expect([...order.deferrals([second, work, doc], loaded).keys()]).toEqual([work]);
  expect(order.deferrals([work], loaded).get(work)).toContain("tables.md");
  const partial = [...loaded, ...pair(doc, guide)];
  expect(order.deferrals([work], partial).get(work)).toContain("fonts.md");
  const complete = [...partial, ...pair(second, "Font instructions")];
  expect(order.deferrals([work], complete).size).toBe(0);
  const multi = { name: "fs.read", args: { files: [doc.args, second.args] } };
  expect(order.deferrals([multi], complete).size).toBe(0);
  expect(new SkillReadOrder(directories).deferrals([multi], prefix).get(multi)).toContain("skill.load");
  const sibling = { name: "fs.read", args: { path: join(dir + "-old", "references", "notes.md") } };
  expect(order.deferrals([sibling, work], complete).size).toBe(0);
});

it("never treats a memory index, narrative, filtered read, or a clipped receipt as a live core", () => {
  const memory: ChatMessage = { role: "system", content: summary, compaction: { recentUserPrompts: [], skills: [{ name, file, resources: [] }] } };
  const history: ChatMessage[] = [
    ...prefix, memory, { role: "assistant", content: toolBody }, ...pair(work, toolBody),
    ...pair(core, toolBody + "\n[Output exceeds 12,000 chars; head/tail shown.]"),
    ...pair(core, toolBody.replace(body, "(empty file)")),
    ...pair(core, toolBody.replace(body, "Start\n... (29,123 bytes / ~490 lines truncated) ...\nEnd")),
    ...pair({ id: "filter", name: "fs.read", args: { path: file, pattern: "layout" } }, body),
  ];
  expect(liveSkillFiles(history).size).toBe(0);
  expect(new SkillReadOrder(directories).deferrals([doc], history).has(doc)).toBe(true);
  expect(liveSkillFiles([...history, ...pair({ id: "read", name: "fs.read", args: { path: file } }, body)])).toEqual(new Set([file]));
});

it.each(["native", "text", "explicit"])("keeps complete %s instructions once, ahead of the current references, over repeated compaction", async mode => {
  const native = mode !== "text";
  const inline = renderActiveSkills([{ meta, body, resources: ["references/tables.md"], truncated: false }])!;
  const selection: ChatMessage[] = mode === "explicit" ? [{ role: "system", content: inline }] : pair(core, toolBody, native);
  let messages = [
    ...prefix, ...selection, ...pair(read("old"), "OBSOLETE".repeat(2000), native), ...pair(work, "Prior step", native),
    ...pair(doc, guide, native), ...pair(second, "Current font rules", native),
  ];
  for (const round of [0, 1, 2]) {
    const source = [...messages, ...pair({ ...work, id: `work-${round}` }, "other data".repeat(3000), native)];
    const snapshot = structuredClone(source);
    messages = round === 1 ? compactMessages(source, { budgetTokens: 0 })
      : (await compactMessagesWithSummary(source, async () => summary, { budgetTokens: 0 })).messages;
    expect(source).toEqual(snapshot);
    expect(messages[0]).toEqual(prefix[0]);
    expect(hasOrphanToolMessages(messages)).toBe(false);
    const text = messages.map(message => message.content).join("\n");
    expect(text.split(body).length).toBe(2);
    expect(text.split(guide).length).toBe(2);
    expect(text.indexOf(body)).toBeLessThan(text.indexOf(guide));
    expect(text).toContain("Current font rules");
    expect(text.includes("OBSOLETE".repeat(2000))).toBe(false);
    expect(messages.find(isCompactionMemoryMessage)?.content.includes(body)).toBe(false);
    expect(new SkillReadOrder(directories).deferrals([doc], messages).size).toBe(0);
    messages = JSON.parse(JSON.stringify(messages));
  }
});

it("does not restore completed or unrelated work from prior turns", async () => {
  const first: ChatMessage[] = [...prefix, ...pair(core, toolBody), ...pair(doc, guide), { role: "assistant", content: "Done." }];
  const next = [...first, { role: "user" as const, content: "New topic" }, ...pair(work, "New data")];
  for (const source of [first, next]) {
    const result = await compactMessagesWithSummary(source, async () => summary, { budgetTokens: 0 });
    expect(liveSkillFiles(result.messages).size).toBe(0);
    expect(result.messages.some(msg => msg.content.includes(body) || msg.content.includes(guide))).toBe(false);
    expect(new SkillReadOrder(directories).deferrals([doc], result.messages).has(doc)).toBe(true);
  }
});

it("keeps a reused prior core only when a current reference relies on it", async () => {
  const messages: ChatMessage[] = [
    ...prefix, ...pair(core, toolBody), { role: "assistant", content: "Ready." },
    { role: "user", content: "Apply the selected layout." }, ...pair(doc, guide), ...pair(work, "Page 1"),
  ];
  const next = await compactMessagesWithSummary(messages, async () => summary, { budgetTokens: 0 });
  expect(next.summarized).toBe(true);
  expect(liveSkillFiles(next.messages)).toEqual(new Set([file]));
  const text = next.messages.map(msg => msg.content).join("\n");
  expect(text.includes(guide)).toBe(true);
  expect(text.indexOf(body)).toBeLessThan(text.indexOf(guide));
  expect(hasOrphanToolMessages(next.messages)).toBe(false);
});

it("requires separate batches for the core, references and ordinary document reads", () => {
  const loaded = [...prefix, ...pair(core, toolBody)];
  for (const files of [[doc.args, work.args], [{ path: file }, work.args], [{ path: file }, doc.args]]) {
    const mixed = { name: "fs.read", args: { files } };
    expect(new SkillReadOrder(directories).deferrals([mixed, work], loaded).get(mixed)).toMatch(/separate/i);
  }
});

it("rejects an empty file result even if the tool envelope is present", () => {
  const call = { id: "empty", name: "fs.read", args: { path: file } };
  expect(liveSkillFiles(pair(call, "")).size).toBe(0);
  const multi = { id: "many", name: "fs.read", args: { files: [{ path: file }] } };
  const empty = `# fs.read file=1/1 path=${JSON.stringify(file)} status=ok\n(empty file)\n# end fs.read file=1/1`;
  expect(liveSkillFiles(pair(multi, empty)).size).toBe(0);
});

it("preserves successful skill receipts when a separate parallel request fails", async () => {
  const failed = read("missing");
  const calls = [doc, failed];
  const messages: ChatMessage[] = [
    ...prefix, ...pair(core, toolBody), { role: "assistant", content: "", toolCalls: calls },
    pair(doc, guide)[1]!, { role: "tool", toolCallId: failed.id, name: failed.name, content: "No such file", ok: false },
    ...pair(work, "DOCUMENT".repeat(4000)),
  ];
  const result = await compactMessagesWithSummary(messages, async () => summary, { budgetTokens: 0 });
  expect(result.messages.some(msg => msg.content.includes(guide))).toBe(true);
  expect(hasOrphanToolMessages(result.messages)).toBe(false);
});

it("rechecks the active selection after loss and only asks for the missing documents", () => {
  const order = new SkillReadOrder(directories, [name]);
  const first = [...prefix, ...pair(core, toolBody)];
  expect(order.deferrals([doc], first).size).toBe(0);
  const complete = [...first, ...pair(doc, guide)];
  expect(order.deferrals([work], complete).size).toBe(0);
  const memory: ChatMessage = {
    role: "system", content: "Session memory from compacted earlier turns:\n" + summary,
    compaction: { recentUserPrompts: [], skills: [{ name, file, resources: ["references/tables.md"] }] },
  };
  const lost = [memory, prefix[1]!];
  expect(order.deferrals([work], lost).get(work)).toContain("Load the full core");
  expect(order.deferrals([core], lost).size).toBe(0);
  const recovered = [...lost, ...pair(core, toolBody)];
  expect(order.deferrals([work], recovered).get(work)).toContain("tables.md");
  expect(order.deferrals([work], [...recovered, ...pair(doc, guide)]).size).toBe(0);
  expect(order.deferrals([work], [structuredClone(memory), ...complete]).size).toBe(0);
});

it("never treats a clipped requested core as delivered and allows reporting or a direction change", () => {
  const order = new SkillReadOrder(directories);
  const direct = { name: "fs.read", args: { path: file }, id: "direct" };
  expect(order.deferrals([direct], prefix).size).toBe(0);
  const clipped = [...prefix, ...pair(direct, "# Output clipped; coverage is incomplete.")];
  expect(order.deferrals([work], clipped).get(work)).toContain("skill.load");
  const stop = { name: "turn.end", args: { reason: "blocked" } };
  expect(order.deferrals([stop], clipped).size).toBe(0);
  expect(order.deferrals([work], [...clipped, { role: "user", content: "Switch to another task" }]).size).toBe(0);
});

it("renders every explicitly selected core in full regardless of combined token count", () => {
  const other = { ...meta, name: "print-layout", dir: join(root, "print-layout"), file: join(root, "print-layout", "SKILL.md") };
  const long = "First line\n" + "Unicode typography 界.\n".repeat(3600) + "End of the first core";
  const rendered = renderActiveSkills([
    { meta, body: long, resources: [], truncated: false },
    { meta: other, body, resources: [], truncated: false },
  ])!;
  expect(rendered.includes(long)).toBe(true);
  expect(rendered.includes(body)).toBe(true);
  expect(liveSkillFiles([{ role: "system", content: rendered }])).toEqual(new Set([file, other.file]));
});
