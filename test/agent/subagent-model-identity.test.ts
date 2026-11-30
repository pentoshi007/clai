import { describe, expect, it } from "vitest";
import { sameModel } from "../../src/agent/subagents/model-identity.js";

const same = (a: string, b: string): boolean => sameModel({ provider: "openrouter", model: a }, { provider: "bedrock", model: b });

describe("subagent model identity", () => {
  it.each([
    ["claude-sonnet-4-5", "anthropic/claude-sonnet-4.5"],
    ["claude-sonnet-4-5-20250929", "claude-sonnet-4.5"],
    ["us.anthropic.claude-sonnet-4-5-20250929-v1:0", "claude-sonnet-4-5"],
    ["meta-llama/Llama-3.1-70B-Instruct", "meta.llama3-1-70b-instruct-v1:0"],
    ["qwen3:32b", "Qwen/Qwen3-32B"],
    ["models/gemini-2.5-pro", "gemini-2.5-pro"],
    ["claude-3-5-sonnet-20241022", "claude-3.5-sonnet"],
    ["openai/gpt-4o:free", "gpt-4o"],
    ["claude-opus-4[1m]", "claude-opus-4"],
    ["gemini-1.5-pro-002", "gemini-1.5-pro"],
  ])("treats %s and %s as the same model", (a, b) => {
    expect(same(a, b)).toBe(true);
  });

  it.each([
    ["gpt-4o", "gpt-4o-mini"],
    ["claude-opus-4", "claude-opus-4-1"],
    ["deepseek-v3", "deepseek-v2"],
    ["gpt-5", "gpt-5.1"],
    ["qwen3:8b", "qwen3:32b"],
    ["claude-sonnet-4-5", "claude-haiku-4-5"],
    ["o3", "o3-mini"],
    ["gemini-2.5-flash", "gemini-2.5-pro"],
    ["llama-3.1-8b", "llama-3.1-70b"],
  ])("distinguishes %s from %s", (a, b) => {
    expect(same(a, b)).toBe(false);
  });
});
