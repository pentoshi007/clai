import { describe, expect, it } from "vitest";
import {
  renderAgentSystemPrompt,
  renderAskSystemPrompt,
  renderCompactAgentSystemPrompt,
  toolNudge,
} from "../src/prompts/index.js";

describe("native prompts", () => {
  it("keeps ten-file guidance consistent in text and full native prompts", () => {
    const prompts = [
      renderAskSystemPrompt(), renderAskSystemPrompt({ nativeTools: true }),
      renderAgentSystemPrompt("fs.read"), renderAgentSystemPrompt("fs.read", { nativeTools: true, slimNative: false }),
    ];
    for (const prompt of prompts) {
      expect(prompt).toMatch(/1–10|max 10/);
      expect(prompt).not.toMatch(/1–6|max 6/);
    }
  });

  it("native agent prompt has no fence protocol (P2-8 dedicated template)", () => {
    const p = renderAgentSystemPrompt("fs.write", { nativeTools: true });
    expect(p).not.toContain("```tool");
    expect(p).toContain("platform tool interface");
    expect(p).not.toMatch(/HOW TO USE TOOLS/i);
    expect(p).toContain("FILE POLICY");
    expect(p).toContain("OPERATING RULES");
    expect(p).toContain("fs.write");
  });

  it("E6 full native catalog remains available when slimNative=false", () => {
    const full = renderAgentSystemPrompt("fs.write", {
      nativeTools: true,
      slimNative: false,
    });
    expect(full).toContain("FILE POLICY");
    // Full encyclopedia still documents exact tool argument shapes.
    expect(full.length).toBeGreaterThan(
      renderAgentSystemPrompt("fs.write", {
        nativeTools: true,
        slimNative: true,
      }).length,
    );
  });

  it("text agent prompt still documents fences", () => {
    const p = renderAgentSystemPrompt("fs.write");
    expect(p).toContain("```tool");
  });

  it("compact native has no fences", () => {
    const p = renderCompactAgentSystemPrompt("fs.write", { nativeTools: true });
    expect(p).not.toContain("```tool");
  });

  it("keeps native slim and full prompts for both identities", () => {
    for (const identity of ["developer", "hacker"] as const) {
      const slim = renderAgentSystemPrompt("fs.read", { nativeTools: true, identity });
      const full = renderAgentSystemPrompt("fs.read", { nativeTools: true, slimNative: false, identity });
      const heading = identity === "hacker" ? "AUTONOMOUS HACKER" : "SOFTWARE ENGINEER & ARCHITECT";
      expect(slim).toContain("platform tool interface");
      expect(slim).not.toContain("```tool");
      expect(slim).toContain(heading);
      expect(full).toContain(heading);
      expect(full.length).toBeGreaterThan(slim.length);
    }
    expect(renderAgentSystemPrompt("fs.read", { nativeTools: true, identity: "developer" }))
      .not.toContain("PENTEST METHODOLOGY");
    expect(renderAgentSystemPrompt("fs.read", { nativeTools: true, identity: "hacker" }))
      .toContain("PENTEST METHODOLOGY");
  });

  it("keeps ask native prompts identity-specific", () => {
    const developer = renderAskSystemPrompt({ nativeTools: true });
    const hacker = renderAskSystemPrompt({ nativeTools: true, identity: "hacker" });
    expect(developer).toContain("SOFTWARE ENGINEER & ARCHITECT");
    expect(developer).not.toContain("OFFENSIVE SECURITY SPECIALIST");
    expect(hacker).toContain("OFFENSIVE SECURITY SPECIALIST");
    expect(hacker).not.toContain("SOFTWARE ENGINEER & ARCHITECT");
  });

  it("delegates long finite work to Responder in every agent prompt variant", () => {
    const tools = "shell.exec, terminal.start, fs.edit";
    const prompts = [
      renderAgentSystemPrompt(tools),
      renderAgentSystemPrompt(tools, { nativeTools: true }),
      renderAgentSystemPrompt(tools, { nativeTools: true, slimNative: false }),
      renderCompactAgentSystemPrompt(tools),
      renderCompactAgentSystemPrompt(tools, { nativeTools: true }),
    ];
    for (const prompt of prompts) {
      expect(prompt).toContain("Always delegate finite work expected to exceed 4–5 minutes to Responder");
      expect(prompt).toContain("shell.exec responder:true");
      expect(prompt).toContain("Interactive sessions use terminal tools");
      expect(prompt).toContain('background:"always" jobs, never Responder');
      expect(prompt).toContain("job.read");
      expect(prompt).not.toContain("never the default for costly work");
    }
  });

  it("ask native removes fence teaching", () => {
    const p = renderAskSystemPrompt({ nativeTools: true });
    expect(p).not.toMatch(/emit a fenced block exactly like this/i);
    expect(p).not.toContain("```tool");
    expect(p).toContain("platform tool interface");
    expect(p).toContain("agent.handoff");
  });

  it("toolNudge dual wording", () => {
    expect(toolNudge(true)).toContain("Call the appropriate tool");
    expect(toolNudge(false)).toContain("```tool");
  });

  it("ask prompt teaches research quality / citations", () => {
    const p = renderAskSystemPrompt({ nativeTools: true });
    expect(p).toMatch(/high-trust|Prefer high-trust/i);
    expect(p).toMatch(/1–3 source URLs|1-3 source URLs|cite 1–3/i);
    expect(p).toMatch(/confirms/i);
  });

  it("keeps shell and interactive terminal selection unambiguous", () => {
    const p = renderAgentSystemPrompt(
      "shell.exec, terminal.start, terminal.send, terminal.read",
      { nativeTools: true },
    );
    expect(p).toContain("Finite chatty work → shell.exec");
    expect(p).toContain("persistent work → background shell.exec");
    expect(p).toMatch(/ssh\/gpg\/passwd login needs a real TTY: terminal\.start\/read/i);
    expect(p).toContain('observe prompt → terminal.send kind:"secret"');
    expect(p).toContain("auto reuses one labeled user password");
    expect(p).toContain('secretSource:"prompt" forces masked entry');
    expect(p).toContain("SSH -V/-G/-Q probes use shell.exec");
  });

  it("agent prompt requires leave server running + report URL for coding plans", () => {
    const p = renderAgentSystemPrompt("shell.start, fs.write", {
      nativeTools: true,
    });
    expect(p).toMatch(/LEAVE(?: the server)? running|leave server running/i);
    expect(p).toMatch(/http:\/\/localhost|<port>|job id|URL \+ job id/i);
    expect(p).toMatch(/Do NOT (?:call plan\.create again|re-plan) only to add/i);
  });

  it("keeps dollar sequences in rendered template values literal", () => {
    const tools = "a$$b $& c $' d";
    expect(renderAgentSystemPrompt(tools)).toContain(`Available tools: ${tools}`);
  });
});
