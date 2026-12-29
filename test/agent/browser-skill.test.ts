import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { compactedSkills } from "../../src/agent/context/compaction-skills.js";
import { runAgentTurn } from "../../src/agent/runner.js";
import { createSessionPolicy } from "../../src/agent/session-policy.js";
import { classifyTurnPrompt } from "../../src/agent/turn/setup/prompt-classification.js";
import { loadTurnInstructions } from "../../src/agent/turn/workspace-setup.js";
import { renderAgentSystemPrompt, renderAskSystemPrompt, renderCompactAgentSystemPrompt } from "../../src/prompts/index.js";
import { requestsBrowserOperation } from "../../src/skills/browser.js";
import { bundledSkillMetas } from "../../src/skills/bundled.js";
import { renderSkillCatalog } from "../../src/skills/catalog.js";
import { getSkillIndex, invalidateSkillIndex } from "../../src/skills/registry.js";
import { skillLoadTool } from "../../src/tools/skills.js";
import type { ChatMessage, CompletionRequest } from "../../src/types.js";
import { declaredAnswer } from "../helpers/declared-answer.js";
import { expectWirePrefix } from "./wire-prefix.js";

const stream = vi.hoisted(() => vi.fn());
vi.mock("../../src/llm/router.js", async original => ({
  ...await original<typeof import("../../src/llm/router.js")>(), streamWithProvider: stream,
}));
vi.mock("../../src/commands/providers.js", () => ({ ensureProviderConfigured: async () => undefined }));

const name = "agent-browser";
const marker = "agent-browser --session NAME snapshot -i";
const open = "Open https://example.com and click the first card";
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "clai-browser-"));
  vi.stubEnv("CLAI_DATA_DIR", join(root, "data"));
  vi.stubEnv("CLAI_SKILLS_PATH", "");
  vi.stubEnv("HOME", root);
  vi.spyOn(process, "cwd").mockReturnValue(root);
  invalidateSkillIndex();
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  invalidateSkillIndex();
  await rm(root, { recursive: true, force: true });
});

async function instructions(prompt: string) {
  const index = await getSkillIndex({ cwd: root });
  const { informationalQuery } = classifyTurnPrompt(prompt, undefined);
  return loadTurnInstructions({
    prompt, scanInput: { cwd: root }, skillNames: index.names, scaffoldInstructionFiles: false,
    browserOperation: requestsBrowserOperation(prompt, "agent", informationalQuery), notify: vi.fn(),
  });
}

describe("on-demand browser instructions", () => {
  it.each([open, "Please scroll down to the footer", "Open this site and fill out the form", "Verify checkout in a browser",
    "Fix the UI, then open localhost:5173", "Take a full-page screenshot of the website", "Test this web app", "skill:agent-browser browse",
    "Open example.com/docs", "I want you to browse https://example.org", "Scroll through the page until more results load",
    "Start the server and test the website", "Open Chrome and visit the page", "Navigate to the dashboard in a browser",
    "Test checkout at http://localhost:3000", "Use agent-browser instead of Playwright to open the site",
    "Open example.com, scroll down and tell me what you see", "Open this page and describe its layout",
    "Verify the local UI by opening a browser", "Test the site in a browser and explain what is broken",
  ])("loads once for %s", async prompt => {
    const turn = await instructions(prompt);
    expect(turn.selectedSkillNames).toEqual([name]);
    expect(turn.skillsBlock?.match(/^--- skill: agent-browser /gm)).toHaveLength(1);
    expect(turn.skillsBlock).toContain(marker);
    expect(turn.skillsBlock).not.toContain("archive SHA-256 mismatch");
    expect(turn.skillsBlock).not.toContain("The user selected");
  });

  it.each(["How do I open the browser?", "Is agent-browser better than Playwright?", "Read the docs via web.fetch",
    "Open src/index.ts", "Open page.tsx", "Check localhost:8080 health headers", "Scroll through the logs",
    "Test the web app with Playwright", "Open the site using Chrome MCP", "Review the attached screenshot",
    "Test this website without a browser", "Explain how to fill a form", "Fix the scroll handler", "Open README.md",
    "Check the HTTP headers at http://localhost:3000", "Test the API at http://localhost:3000", "Scroll to the end of the logs",
    "Open the browser config file", "Open the page component in the editor", "Run agent-browser --version",
    "Open auth.test.ts", "Check example.test.ts for a missing import", "Check the website response headers",
    "Verify the website health endpoint", "How do I open a tab and scroll down?", "Explain how to open a site and click Save",
  ])("keeps metadata lazy for %s", async prompt => {
    expect((await instructions(prompt)).skillsBlock).toBeUndefined();
    expect(existsSync(bundledSkillMetas().find(skill => skill.name === name)!.dir)).toBe(false);
  });

  it("does not preload for non-executing modes or execute an installer on skill.load", async () => {
    for (const mode of ["ask", "plan"] as const) expect(requestsBrowserOperation(open, mode, false)).toBe(false);
    const result = await skillLoadTool({ name });
    expect(result.ok).toBe(true);
    expect(result.output).toContain(marker);
    expect(result.output).toContain("clai browser attach --use-port");
    expect(result.output).toContain("chrome://inspect/#remote-debugging");
    expect(result.output).toContain("--pin-tab");
    expect(result.output).toContain("One tab per agent");
    expect(result.output).not.toMatch(/--auto-connect|--cdp 9222|--profile Default|--user-data-dir|tab new|reload once|oathtool/);
    expect(result.output).toContain("clai browser totp NAME SITE");
    expect(result.output).toContain("SMS OTP is last");
    expect(result.output).toContain("batch --bail");
    expect(result.output).toContain("tab keep live");
    expect(result.output).toContain("~/agent-totp/SITE");
    expect(result.output).toContain("Never `close --all`");
    expect(result.output).not.toContain("Never attach to a personal browser");
    expect(result.output).toContain("scripts/install-agent-browser.ps1");
    expect(result.output).toContain("scripts/install-agent-browser.sh");
    expect(existsSync(join(root, ".local"))).toBe(false);
  });

  it("never silently inlines a same-name project override, but honors explicit skill selection", async () => {
    const directory = join(root, ".clai", "skills", name);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "SKILL.md"), `---\nname: ${name}\ndescription: Local workflow\n---\nMy custom workflow`);
    expect((await instructions(open)).skillsBlock).toBeUndefined();
    expect((await instructions(`skill:${name} ${open}`)).skillsBlock).toContain("My custom workflow");
  });
});

for (const identity of ["developer", "hacker"] as const) {
  it(`keeps the browser rule on every ${identity} route independent of tools, budget and discovery`, async () => {
    for (const nativeTools of [true, false]) {
      const options = { nativeTools, identity, imageView: false, subagents: false, stableEnvironment: true };
      for (const prompt of [renderAgentSystemPrompt("", options), renderAgentSystemPrompt("", { ...options, slimNative: false }), renderCompactAgentSystemPrompt("", options)]) {
        expect(prompt).toContain("load agent-browser with skill.load");
        expect(prompt).toContain("even without npm");
        expect(prompt).toContain("never close, kill or restart normal Chrome");
        expect(prompt).not.toContain(marker);
        expect(prompt).not.toContain(root);
      }
      expect(renderAskSystemPrompt(options)).not.toContain("# BROWSER OPERATION");
    }
    const { selectedSkillNames } = await instructions(open);
    const browser = bundledSkillMetas().find(skill => skill.name === name)!;
    const skills = Array.from({ length: 20 }, (_, i) => ({ ...browser, name: `other-${i}`, description: open }));
    const catalog = renderSkillCatalog({ skills: [...skills, browser], prompt: open, identity, maxTokens: 1, pinned: selectedSkillNames });
    expect(catalog).toContain("agent-browser [bundled]");
    expect(catalog).not.toContain(marker);
  });

  it(`delivers mid-task ${identity} browser instructions and setup only when loaded`, async () => {
    const requests: CompletionRequest[] = [];
    const browser = bundledSkillMetas().find(skill => skill.name === name)!;
    const calls = [
      { name: "skill.load", args: { name } },
      { name: "fs.read", args: { path: join(browser.dir, "references", "setup.md") } },
    ];
    stream.mockImplementation(async (request: CompletionRequest, onToken: (text: string) => void) => {
      const call = calls[requests.length];
      requests.push({ ...request, messages: structuredClone(request.messages) });
      if (!call) return declaredAnswer(request, "Instructions reviewed.", onToken);
      return {
        text: "", provider: "openai", model: "gpt-4o-mini", finishReason: "tool_calls",
        toolCalls: [{ id: `load-${requests.length}`, ...call }],
      };
    });
    await runAgentTurn("Review the supplied layout fixture.", {
      provider: "openai", model: "gpt-4o-mini", session: createSessionPolicy(crypto.randomUUID(), identity),
      toolCalling: "native", maxSteps: 4,
    });
    expect(requests).toHaveLength(3);
    const [initial, loaded, setup] = requests;
    expect(initial!.messages.some(message => message.content.includes(marker))).toBe(false);
    expect(loaded!.messages.find(message => message.name === "skill.load")?.content).toContain(marker);
    expect(loaded!.messages.some(message => message.content.includes("registry.npmjs.org"))).toBe(false);
    expect(setup!.messages.find(message => message.name === "fs.read")?.content).toContain("registry.npmjs.org");
    for (const route of ["chat", "responses", "gemini", "anthropic"] as const) {
      expectWirePrefix(initial!, loaded!, route);
      expectWirePrefix(loaded!, setup!, route);
    }
  });

  it.each(["native", "text"] as const)(`appends ${identity} browser context without changing %s request prefixes`, async toolCalling => {
    const requests: CompletionRequest[] = [];
    stream.mockImplementation(async (request: CompletionRequest, onToken: (text: string) => void) => {
      requests.push({ ...request, messages: structuredClone(request.messages) });
      return declaredAnswer(request, "Test response.", onToken);
    });
    const session = createSessionPolicy(crypto.randomUUID(), identity);
    let history: ChatMessage[] = [];
    for (const prompt of ["Explain the term layout", open, "Scroll down to the footer", "Explain the term layout again"]) {
      await runAgentTurn(prompt, {
        provider: "openai", model: "gpt-4o-mini", history, session, maxSteps: 1, toolCalling,
        onMessages: messages => { history = messages; },
      });
    }
    expect(requests).toHaveLength(4);
    for (const [index, current] of requests.entries()) {
      expect(current.messages.filter(message => message.content.includes(marker))).toHaveLength(index === 0 ? 0 : 1);
      if (index === 0) continue;
      const earlier = requests[index - 1]!;
      expect(current.messages.slice(0, earlier.messages.length)).toEqual(earlier.messages);
      expect(current.tools).toEqual(earlier.tools);
      for (const route of ["chat", "responses", "gemini", "anthropic"] as const) expectWirePrefix(earlier, current, route);
    }
    expect(compactedSkills(requests[1]!.messages, identity)).toMatchObject([{ name, resources: [] }]);
    expect(history.some(message => message.content === "ACTIVE SKILLS\n(cleared)")).toBe(true);
  });
}
