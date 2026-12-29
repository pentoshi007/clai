# Security skill (`clai-superman-skill`)

[← Back to README](../README.md)

`clai-superman-skill` is clai's bundled, on-demand methodology library for authorized security work: web/API/JS, mobile, AD/identity, cloud, network, native/protocols, reverse engineering, firmware/OT, AI/LLM agents, code/CI audits, crypto, red team, and incident response.

It does **not** grant permissions, waive scope, or guarantee findings. Only test systems you own or have written permission to assess.

## How to use it

- **Automatic discovery (`hacker` identity):** When working on substantive security tasks in `/hacker` mode, clai loads the core and pulls in only the domain references needed for the current target. Ordinary coding and simple definitions do not load it.
- **Explicit load:** Include `skill:clai-superman-skill` in a prompt or pick it from `/skills`.
- **Inspect or refresh:** `/skills list` shows the active version; `/skills refresh` rescans skill directories.
- **Pair with tools:** Run `/setup` to install or update tools listed in the skill's [setup inventory](../resources/skills/clai-superman-skill/references/setup-inventory.md). Combine with `/scope`, `/mcp caido|zap|burp-dast`, and `/rea` for full workflows.

## Recommended security setups

```sh
clai authorize-pentest AGREE
clai --identity hacker
```

- **Pre-flight before starting:** Run `/setup` first to install/update required local tools; start Caido or ZAP and connect MCPs up front (`/mcp setup caido` or `/mcp setup zap`, `/mcp add gmail` for auto-reading OTPs/signup links, then `/mcp all` to activate); for `agent-browser`, enable remote debugging at `chrome://inspect/#remote-debugging` in the authorized Default profile and click **Allow** only when clai requests it ([browser setup](usage.md#browser-automation)); enable `/rtk on`, `/effort high` (or `ultra`), `/orchestrator on`, `/search tavily` (or `brave`/`exa`), `/creds` (test creds + Machine sudo password), and backup keys with `/fallback on`.
- **Bug bounty:** Add exact program scope via `/scope add --targets '*.target.example' --exclude '=blog.target.example'` (and `--max-rate` / `--max-concurrency` via `clai scope new --session <id>`), then detach long hunts with `/minimise`.
- **Pentesting / VAPT:** Set full engagement rules via `clai scope new --session <id>` (`--name`, `--targets`, `--exclude`, `--phases`, `--ports`, `--methods`, `--expires`, `--note`), add `/mcp add burp-dast` if available, store VPN/SSH/sudo secrets in `/creds`, and run `/save <engagement>` for multi-day resume.
- **Mobile / Electron / binary targets:** Add `/rea setup` and `/rea engines` (install Ghidra + JDK 21 if decompiling native code), then attach `@rea`.

Full walkthroughs and flags: [best setups](usage.md#best-setups) and [authorized security testing](usage.md#authorized-security-testing).

## Customizing / overriding

Create a skill with the same name (`clai-superman-skill/SKILL.md`) in a higher-precedence root to override the bundled version:

1. Custom roots (`CLAI_SKILLS_PATH`)
2. Project (`.clai/skills/`)
3. User (`~/.clai/skills/`)
4. Bundled (built into clai)

Source: [`resources/skills/clai-superman-skill/SKILL.md`](../resources/skills/clai-superman-skill/SKILL.md).

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Skill not loading automatically | Switch to `/hacker`, or invoke explicitly with `skill:clai-superman-skill`. |
| Custom override not picked up | Run `/skills refresh` and check `/skills list` for precedence and directory name (`clai-superman-skill/SKILL.md`). |
| Missing scanner/CLI during assessment | Run `/setup` or `clai doctor` to inspect installed security tools and install commands. |
| Security test blocked by scope | Run `/scope status` — exclusions always override targets. |
