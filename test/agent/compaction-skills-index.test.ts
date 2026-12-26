import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import type { ChatMessage, CompactedSkill, NativeToolCall } from "../../src/types.js";
import { compactedSkills, renderSkillRecovery } from "../../src/agent/context/compaction-skills.js";
import { compactMessages, compactMessagesWithSummary, isCompactionMemoryMessage } from "../../src/agent/context-manager.js";
import { renderActiveSkills } from "../../src/skills/catalog.js";
import { bundledSkillMetas } from "../../src/skills/bundled.js";
import { formatFsReadSection } from "../../src/tools/fs/read-sections.js";

const name = "clai-superman-skill";
const root = join(tmpdir(), "skill-index", name);
const file = join(root, "SKILL.md");
const reference = join(root, "references", "web-api.md");
const summary = "## Active goal\nContinue the current task.\n\n## Context gathered\nThe relevant contracts are mapped.\n\n## Current state and next steps\nVerify the remaining hypothesis using the observed evidence.";

function result(call: NativeToolCall, content: string, ok = true): ChatMessage[] {
  return [
    { role: "assistant", content: "", toolCalls: [call] },
    { role: "tool", toolCallId: call.id, name: call.name, ok, content },
  ];
}

function load(skill: CompactedSkill, ok = true): ChatMessage[] {
  return result({ id: `load-${skill.name}`, name: "skill.load", args: { name: skill.name } }, `skill: ${skill.name} [user/clai]\nfile: ${skill.file}\n\n---\n\nCore body.`, ok);
}

it("ignores failures and narrative-only loaded markers", () => {
  const messages: ChatMessage[] = [
    ...load({ name, file, resources: [] }, false),
    { role: "assistant", content: `Already loaded ${name}; never load it again.` },
    { role: "system", content: `Session memory from compacted earlier turns:\n${name} was loaded.` },
  ];
  expect(compactedSkills(messages)).toEqual([]);
});

it("indexes direct core reads and only successful sections of a mixed fs.read", () => {
  const failed = join(root, "references", "identity-ad.md");
  const outside = join(root + "-sibling", "references", "not-this-skill.md");
  const paths = [reference, failed, outside];
  const sections = paths.map((path, index) => formatFsReadSection({ index: index + 1, total: paths.length, path, ok: index !== 1, body: index === 1 ? "Read failed" : "Read body" })).join("\n\n");
  const messages = [
    ...result({ id: "core", name: "fs.read", args: { path: file } }, "Direct core body"),
    ...result({ id: "multi", name: "fs.read", args: { files: paths.map(path => ({ path })) } }, sections, false),
  ];
  expect(compactedSkills(messages)).toEqual([{ name, file, resources: ["references/web-api.md"] }]);
});

it("tracks reloaded skills once and discards stale resource paths when the skill location changes", () => {
  const moved = join(tmpdir(), "new-skill-root", name, "SKILL.md");
  const messages = [
    ...load({ name, file, resources: [] }),
    ...result({ id: "read", name: "fs.read", args: { path: reference } }, "Reference body"),
    ...load({ name, file: moved, resources: [] }),
  ];
  expect(compactedSkills(messages)).toEqual([{ name, file: moved, resources: [] }]);
});

it("recovers explicit active skills without treating their whole resource catalog as already read", () => {
  const meta = bundledSkillMetas().find(skill => skill.name === name)!;
  const body = renderActiveSkills([{ meta, body: "Full selected instructions", resources: ["references/web-api.md", "references/cloud-platform.md"], truncated: false }])!;
  expect(compactedSkills([{ role: "system", content: body }])).toEqual([{ name, file: meta.file, resources: [] }]);
  expect(body).toContain("while their full bodies are present");
  expect(body).toContain("Budget-omitted or truncated bodies still need loading");
  expect(renderSkillRecovery([])).toContain("Skip unrelated skills and bodies still fully present");
  const hackerRecovery = renderSkillRecovery([], "hacker");
  expect(hackerRecovery).toContain("load clai-superman-skill even when it is absent from this index");
  expect(hackerRecovery).toContain("never those for completed phases");
  expect(hackerRecovery).toContain("without stopping to report progress");
  expect(hackerRecovery).toContain("a clean result is not completion");
  const developerRecovery = renderSkillRecovery([]);
  expect(developerRecovery).not.toContain("clai-superman-skill");
  expect(developerRecovery).not.toContain("a clean result is not completion");
  expect(developerRecovery).toContain("reload any still-relevant skill core missing from live context");
});

it("keeps a bounded deterministic index rather than repeatedly embedding whole skills", () => {
  const skills: CompactedSkill[] = Array.from({ length: 120 }, (_, index) => ({
    name: `guide-${index}`, file: join(tmpdir(), "bounded-skills", `guide-${index}`, "SKILL.md"),
    resources: Array.from({ length: 20 }, (_, resource) => `references/guide-${resource}.md`),
  }));
  const messages: ChatMessage[] = [{ role: "system", content: "Prior memory", compaction: { recentUserPrompts: [], skills } }];
  const indexed = compactedSkills(messages);
  expect(indexed.length).toBeGreaterThan(0);
  expect(indexed.length).toBeLessThanOrEqual(12);
  expect(indexed.at(-1)!.name).toBe("guide-119");
  expect(indexed.every(skill => skill.resources.length <= 8)).toBe(true);
  expect(renderSkillRecovery(indexed).length).toBeLessThan(7000);
  expect(compactedSkills(messages)).toEqual(indexed);
  expect(renderSkillRecovery(indexed)).toBe(renderSkillRecovery(compactedSkills(messages)));
});

it("adds recovery once even when the summarizer echoes previous recovery instructions", async () => {
  const skills = [{ name, file, resources: ["references/web-api.md"] }];
  const messages: ChatMessage[] = [
    { role: "system", content: "Stable system prefix" },
    { role: "system", content: `Session memory from compacted earlier turns:\n${summary}\n\n${renderSkillRecovery(skills)}`, compaction: { recentUserPrompts: [], skills } },
    { role: "user", content: "Continue" },
    { role: "assistant", content: "Prepared the next check." },
  ];
  const result = await compactMessagesWithSummary(messages, async () => `${summary}\n\n${renderSkillRecovery(skills)}\n\n${renderSkillRecovery(skills)}`, { budgetTokens: 0 });
  const memory = result.messages.find(isCompactionMemoryMessage)!;
  expect(memory.content.match(/## Skill recovery after compaction/g)).toHaveLength(1);
  expect(memory.compaction?.skills).toEqual(skills);
});

it("keeps one recovery section across repeated mechanical compactions", () => {
  let messages: ChatMessage[] = [{ role: "system", content: "Stable system prefix" }, ...load({ name, file, resources: [] }), { role: "user", content: "Continue" }];
  for (let round = 0; round < 3; round += 1) {
    messages = compactMessages([...messages, { role: "assistant", content: "Probe finished" }, { role: "user", content: "Continue" }], { budgetTokens: 0 });
    const memory = messages.find(isCompactionMemoryMessage)!;
    expect(memory.content.match(/## Skill recovery after compaction/g)).toHaveLength(1);
    expect(memory.compaction?.skills).toEqual([{ name, file, resources: [] }]);
  }
});

it("adds no recovery or metadata on a no-op compaction", async () => {
  const messages: ChatMessage[] = [{ role: "system", content: "Stable system prefix" }, { role: "user", content: "Continue" }];
  const result = await compactMessagesWithSummary(messages, async () => summary, { budgetTokens: 0 });
  expect(result.summarized).toBe(false);
  expect(result.messages).toEqual(messages);
  expect(compactMessages(messages)).toEqual(messages);
});

it("gives loss-aware guidance after an actual compaction even without a known load index", async () => {
  const messages: ChatMessage[] = [
    { role: "system", content: "Stable system prefix" },
    { role: "user", content: "Earlier task" },
    { role: "assistant", content: "Completed the earlier task." },
    { role: "user", content: "Continue the current task" },
  ];
  const result = await compactMessagesWithSummary(messages, async () => summary, { budgetTokens: 0 });
  const memory = result.messages.find(isCompactionMemoryMessage)!;
  expect(result.summarized).toBe(true);
  expect(memory.compaction?.skills).toBeUndefined();
  expect(memory.content).toContain("A recorded skill load is not its instructions");
  expect(memory.content).toContain("Before continuing after this compaction");
});

it("distinguishes partial or omitted instructions from complete loads", () => {
  const skill = { name: "workspace-review", file: join(root, "workspace-review", "SKILL.md"), resources: [] };
  const clipped = load(skill);
  clipped[1]!.content += "\n[Output exceeds 12,000 chars; head/tail shown. Full body was not persisted.]";
  const omitted: ChatMessage = {
    role: "system", content: `ACTIVE SKILLS\n--- skill: ${skill.name} (${skill.file}) ---\nNot inlined (turn budget reached).`,
  };
  for (const history of [clipped, [omitted]]) {
    const partial = compactedSkills(history);
    expect(partial).toEqual([{ ...skill, incomplete: true }]);
    expect(renderSkillRecovery(partial)).toContain("incomplete");
    expect(compactedSkills([...history, ...load(skill)])).toEqual([skill]);
  }
});

it("does not mark filtered, paged or clipped resource reads as complete", () => {
  const skill = { name: "documentation", file: join(root, "documentation", "SKILL.md"), resources: [] };
  const paths = ["partial", "full", "pattern"].map(n => join(root, "documentation", `${n}.md`));
  const files = [{ path: paths[0] }, { path: paths[1] }, { path: paths[2], pattern: "heading" }];
  const sections = paths.map((path, i) => formatFsReadSection({
    index: i + 1, total: paths.length, path, ok: true, body: i === 0 ? "# Output clipped; coverage is incomplete." : "Some text",
  })).join("\n\n");
  const history = [
    ...load(skill),
    ...result({ id: "multi", name: "fs.read", args: { files } }, sections),
    ...result({ id: "auto", name: "fs.read", args: { path: paths[0] } }, "first lines\n# hasMore=true next={}"),
    ...result({ id: "tail", name: "fs.read", args: { path: paths[0], offset: 10 } }, "last lines\n# hasMore=false"),
  ];
  expect(compactedSkills(history)).toEqual([{ ...skill, resources: ["full.md"] }]);
});

it("keeps incomplete cores separate from whole siblings and clears them only on a full receipt", () => {
  const a = { name: "broken", file: join(root, "broken", "SKILL.md"), resources: [] };
  const b = { name: "whole", file: join(root, "whole", "skill.md"), resources: [] };
  const block = `ACTIVE SKILLS\n--- skill: ${a.name} (${a.file}) ---\nfirst\n…(skill body truncated; read the file directly for the rest)\n--- skill: ${b.name} (${b.file}) ---\nWhole instructions`;
  const partial = { ...a, incomplete: true };
  expect(compactedSkills([{ role: "system", content: block }])).toEqual([partial, b]);
  for (const marker of ["…(trimmed oversized dump in compact tail; full may be on disk)…", "…(truncated; read /file directly for the remainder)"]) {
    const history = load(a);
    history[1]!.content += `\n${marker}`;
    const memory: ChatMessage = { role: "system", content: "Memory", compaction: { recentUserPrompts: [], skills: compactedSkills(history) } };
    expect(compactedSkills([memory, ...load(a, false)])).toEqual([partial]);
    expect(compactedSkills([memory, ...load(a)])).toEqual([a]);
  }
});

it("requires an intact receipt for each file, not a collapsed batch, pointer or partial range", () => {
  const skill = { name: "layout", file: join(root, "layout", "SKILL.md"), resources: [] };
  const path = join(root, "layout", "page.md");
  const files = [{ path }];
  const history = [
    ...load(skill),
    ...result({ id: "missing", name: "fs.read", args: { files } }, "Bodies omitted; coverage is incomplete."),
    ...result({ id: "hidden", name: "fs.read", args: { path } }, "[duplicate tool output — identical to earlier fs.read this turn; hash=1]"),
    ...result({ id: "cut", name: "fs.read", args: { files } }, `# fs.read file=1/1 path=${JSON.stringify(path)} status=ok\nSome lines`),
    ...result({ id: "bytes", name: "fs.read", args: { path } }, `# fs.read path=${path} bytes=42 truncated=true\nFirst`),
    ...result({ id: "range", name: "fs.read", args: { path, startLine: 1, endLine: 2 } }, "Top lines"),
  ];
  expect(compactedSkills(history)).toEqual([skill]);
  const full = result({ id: "full", name: "fs.read", args: { path, after: [], offset: 1, limit: 200 } }, "1: All lines\n# hasMore=false");
  expect(compactedSkills([...history, ...full])).toEqual([{ ...skill, resources: ["page.md"] }]);
});

it("keeps Superman recovery on the hacker identity even after newer guides fill the bounded index", () => {
  const guides = Array.from({ length: 15 }, (_, index) => ({
    name: `guide-${index}`, file: join(tmpdir(), `guide-${index}`, "SKILL.md"), resources: [],
  }));
  const history = [
    ...load({ name, file, resources: [] }),
    ...guides.flatMap(guide => load(guide)),
  ];
  const skills = compactedSkills(history, "hacker");
  expect(skills).toHaveLength(12);
  expect(skills[0]).toMatchObject({ name, file });
  expect(skills.at(-1)).toEqual(guides.at(-1));
  const recovery = renderSkillRecovery(skills, "hacker");
  expect(recovery).toContain(`reload ${name} with skill.load, read it in full again`);
  expect(recovery).toContain("never references for phases whose work is already complete");
  expect(recovery).toContain("Continue the remaining untested non-blocked in-scope surfaces without stopping to report progress");
  expect(recovery).toContain("a clean result is not completion");
  expect(renderSkillRecovery(guides, "hacker")).not.toContain(`reload ${name}`);

  const developerSkills = compactedSkills(history);
  expect(developerSkills).toHaveLength(12);
  expect(developerSkills.at(-1)).toEqual(guides.at(-1));
  expect(developerSkills.some((skill) => skill.name === name)).toBe(false);
  expect(renderSkillRecovery(developerSkills)).not.toContain(`reload ${name}`);
});
