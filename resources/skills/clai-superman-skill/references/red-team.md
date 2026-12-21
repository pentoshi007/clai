# Red team operations and adversary emulation

Use when the engagement is adversary emulation: prove a realistic attack path to a defined objective (flag, crown-jewel access, control failure) rather than enumerate every vulnerability. Success is objective impact under agreed rules with detection evidence, not CVE count. Work to MITRE ATT&CK Enterprise/ICS as the shared language; verify current technique definitions before reporting IDs. Purple-team variants make detection the deliverable; coordinate telemetry expectations with [security operations](security-operations.md).

## Plan like an adversary, document like an auditor

Define before acting: objective and proof condition, in-scope initial-access vectors, prohibited techniques (data destruction, real-user harm, unapproved persistence), target users/systems, test windows, deconfliction contacts, and the emergency stop procedure. Every action later maps to objective progress or gets cut. Keep the operations ledger ([operations](operations.md)) plus an action log with timestamps, operator, technique, and expected telemetry — the blue team cannot learn from actions you cannot reconstruct.

OPSEC is a professional duty, not theatrics: agreed infrastructure, no testing from personal systems, no touching out-of-scope assets discovered en route, minimal noise consistent with the scenario (stealth requirements come from the scenario, not ego), and immediate reporting of accidental out-of-scope impact.

## Initial access families (choose what the scenario allows)

- **Phishing/social (human vectors):** only with explicit authorization and agreed targets/controls. Test the full chain: delivery past mail controls ([network and infrastructure](network-infra.md) mail checks), user action, payload execution controls, credential capture posture with synthetic inputs. Never harvest real credentials; prove the path with test accounts and canary submissions.
- **External service exploitation:** internet-facing apps and gateways via [web and API](web-api.md) and [systems and protocols](systems-protocols.md); valid accounts from agreed credential testing; exposed management planes.
- **Valid accounts and trust paths:** partner/VPN/SSO access, supplier portals, cloud keys from agreed sources. Identity depth: [identity and AD](identity-ad.md).
- **Physical/wireless:** only where explicitly scoped; [wireless, IoT and OT](wireless-iot-ot.md) safety rules still bind.

For each foothold record: exact vector, identity obtained, host context, stability, detection events observed, and the next privilege question. A shell without context is trivia; context decides the path.

## Execution, persistence, and privilege escalation

Pick the boring reliable primitive that fits the objective; novelty is for researchers, reliability is for operators. Execution: abuse signed/trusted binaries and application features before exotic loaders; validate in a replica when a control (app allowlisting, script policy) is the question. Persistence: only mechanisms the scenario approves, each one logged with removal instructions at creation time (persistence you cannot clean is a liability, not a win). Privilege escalation: host tradecraft per OS in [systems and protocols](systems-protocols.md), domain tradecraft in [identity and AD](identity-ad.md), cloud in [cloud and platforms](cloud-platform.md). Prove each escalation with the minimum capability change.

Defense evasion is tested, not assumed: when the scenario asks whether controls detect a technique, run the technique, record exactly which pipeline stage fired ([security operations](security-operations.md) pipeline), and vary one dimension (parent process, user, timing) per re-test. Do not disable or tamper with defensive tooling unless the scenario explicitly authorizes it; a blinded sensor proves nothing about detection.

**Endpoint telemetry surfaces (EDR/AV evasion measurement).** Reverse the defender before choosing a countermeasure. Four telemetry surfaces decide most endpoint detection: user-mode ntdll inline hooks; kernel callbacks (process, thread, image, registry); ETW providers (ETW-TI); and AMSI scanning. Map each to the countermeasure class under test: a fresh ntdll copy, direct or indirect syscall stubs with dynamically resolved SSNs (SysWhispers3-class, Hell's Gate/Halo's Gate writeups), sleep-time memory obfuscation (Ekko-class) and hardware-breakpoint redirection for user-mode hooks; call-stack spoofing or routing through legitimate trigger chains for kernel callbacks; `EtwEventWrite` patching or provider teardown via `NtTraceControl` for ETW; `AmsiScanBuffer` patching, hardware-breakpoint redirection or a clean `amsi.dll` copy for AMSI. Dynamic API observation (API Monitor-class) and Sysmon events supplement the survey. Combine classes — each surface needs its own answer — and order them so telemetry is silenced before unhooking, or the unhook alert arrives first. Modern EDRs treat ETW plus kernel callbacks as primary; user-mode unhooking alone is a dated answer.

Inventory the lab host first (security services and filter drivers), survey hooks by diffing in-memory ntdll `.text` against the on-disk copy (`pe-sieve` automates the sweep; kernel-callback enumeration needs windbg or a driver-inspection tool), then verify each technique in an isolated lab VM with the trial EDR and a Sysmon baseline. Record which source fires: AMSI, ETW-TI, Sysmon events 1/7/8/10, or the console. Map findings to verified ATT&CK IDs (T1562.001, T1562.006, T1055, T1027) and use placeholders only in reports. No Windows lab VM means the gap is reported and the technique is never simulated.

## Lateral movement and objective action

Move by identity before exploits: reuse the target's own remote services (SMB/WinRM/RDP/SSH, cloud APIs, orchestration) with legitimately obtained test-context credentials; each hop re-asks "who am I here, what can this identity do, what does the log say?" Pivoting through dual-homed hosts and jump servers follows the conduit map in [network and infrastructure](network-infra.md). Collection and exfiltration are demonstrated with canary data of agreed sensitivity to an agreed destination — real customer data never moves. Impact actions (simulated destruction, encryption, fraud) stay simulated unless leadership signed the specific action; the proof is capability at the threshold, documented, not executed harm.

## Command and control (scenario infrastructure)

Use only agreed C2 channels and infrastructure; keep traffic profiles inside the scenario's realism and the network's tolerance (no stress, no third-party harm). Record channels, fallback behavior, and kill procedures. If C2 is blocked, that is a detection/prevention result to log stage-by-stage, not a failure to hide with ever-more-exotic channels unless the scenario asks for evasion depth.

## Chaining discipline and reporting

Chains follow the core rule: every edge proven under compatible identity/network/timing before the next begins. The report separates demonstrated path (what you did, telemetry produced), inferred extensions (what the same access plausibly enables, untested), and control assessment (which stages detected/blocked/missed). Map techniques to verified ATT&CK IDs with the observed procedure, not the aspiration. Close with full cleanup: accounts, persistence, implants, firewall/DNS changes, and test data removed or handed to owners with receipts. An emulation that cannot prove cleanup is unfinished.

## What red teaming is not

Not a vulnerability scan with extra steps (if the client needs coverage, that is a pentest — say so), not persistence for its own sake, not data theft theater, and not permission to social-engineer real employees beyond the agreed design. When the objective is reached early, stop expanding unless the scenario values alternate paths; when it is unreachable, the honest deliverable is the proven partial path plus the control that stopped it.

## When blocked on an operation: research the next step

Operators get blocked at controls, not at shells. Initial access denied: revisit the agreed vector list and the target's real externals ([recon](recon-surface.md)) instead of improvising new social vectors. Execution blocked by allowlisting/script policy: research the platform's trusted-binary and application-control model and test the signed, living-off-the-land path the policy actually permits, in a replica first. Detection fires early: localize which pipeline stage fired ([security operations](security-operations.md)), vary exactly one dimension, and re-test — and remember ATT&CK's current editions restructure evasion into stealth and defense-impairment tactics, so map with current definitions. Lateral movement stuck: move by identity (the target's own remote services and cloud APIs) before exploits, and re-ask who you are on each hop. Every block produces a control finding with stage evidence; that is deliverable value, not failure. Never widen scope, touch real user data, or disable defenses to unblock yourself unless the scenario explicitly authorizes it.

**Field kit.** Atomic technique tests (Atomic Red Team-class) validate detection per ATT&CK technique; automated emulation platforms (CALDERA-class) chain techniques for integration-level validation; C2 frameworks only as agreed. The action log plus ATT&CK mapping is the deliverable's backbone — if a technique cannot be logged and mapped, it does not get run.

**Signature moves practitioners try early:** pick the objective's cheapest identity path, not the loudest exploit; validate one Atomic-style technique per control before chaining; move laterally with the target's own remote services first; keep the action log contemporaneous (reconstructed logs are fiction); prove exfiltration with canary data to an agreed destination and stop.

## Research shelf (open these when stuck)

- [MITRE ATT&CK Enterprise](https://attack.mitre.org/matrices/enterprise/) — current technique definitions and procedure examples.
- [Atomic Red Team](https://github.com/redcanaryco/atomic-red-team) and [CALDERA](https://github.com/mitre/caldera) — per-technique tests and emulation chains.
- Vendor control docs (EDR, identity, mail/web gateways) for the exact product blocking you — evasion claims need its real model.
