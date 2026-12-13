# Hosts, services, native code and protocols

Use for host/network assessments, service implementations, native parsers and binary research. Avoid defaulting every engagement to a web scan. Select a technique from the observed protocol and attacker capability. Approach: identify the service truth, test its identity boundary, chase the privilege boundary, and treat every parser as a fuzzing candidate until its input discipline is understood.

## Model vantage and execution

Record asset/address/virtual host, transport, negotiated protocol, service/build, network origin and available identity. For local work record OS/kernel, architecture, effective user/groups/token, sandbox/container and filesystem/mount context. Resolve process/service identity rather than assuming the login principal owns everything.

Inventory meaningful services and management planes using approved discovery. Observe handshake, protocol capabilities and actual authentication/authorization before choosing a scanner or exploit. Include UDP/IPv6, alternate bindings and discovery protocols when supported by the environment and scope—not because every port must always be sprayed.

A banner is a version claim. Confirm build, vendor backports, enabled feature, compile/runtime mitigations and the vulnerable path. A package advisory may apply while the reachable deployment path does not; conversely a recent banner doesn't prove every component is fixed. **The backport rule:** enterprise Linux and vendor appliances routinely patch without changing banner versions. Applicability proof needs at least two of: exact package/build evidence, feature-state check, behavioral differential against known-patched behavior, or a safe exploit-check in a replica. One alone stays an observation.

## Network/service families

| Observed interface | High-value boundaries | Minimal discriminating proof |
| --- | --- | --- |
| SSH/RDP/WinRM/management API | Auth methods, role enforcement, forwarding/session features, weak recovery/default configuration | Test identity's actual allowed operation and denied equivalent, without lockout or broad guessing |
| SMB/NFS/file shares | Effective share plus filesystem ACL, identity mapping, symlinks/path translation, signing | Controlled file under owner/non-owner principals; separate read/write from execution |
| DNS/mail/directory | Recursion/zone/relay policy, parser/binding ambiguities, auth forwarding, tenant isolation | Protocol-correct controlled transaction with origin and destination evidence |
| Database/cache/queue | Auth/role isolation, dangerous extension/admin features, publish/consume permissions | Read/write or receive a canary in the permitted test namespace; open port isn't data access |
| Backup/orchestration/monitoring | Privileged agents, credential delivery, job definitions, restore path, management trust | Low-trust actor influences a controlled privileged operation, not just reads its UI |
| RPC/custom binary protocol | Message framing, length/count checks, state transitions, identity binding, version negotiation | Reproducible protocol input tied to a rejected invariant or bounded crash in a safe harness |

Don't treat an exposed service as a vulnerability unless exposure violates an expected boundary or enables a demonstrated unsafe capability. Do not test fragile services with unconstrained malformed traffic on production.

Service-specific depth worth internalizing: databases expose dangerous superpowers per engine (file read/write primitives, extension loading, linked servers, command features) — test role isolation between app role and admin role, not just login; caches/queues often have no auth by design assumption — test network reachability claims; orchestration agents (config management, CI runners, backup) execute as SYSTEM/root by design, so any low-privilege write to their inputs is privilege escalation by architecture.

## Host privilege boundaries

Trace a lower-privileged actor's controllable data to a higher-privileged interpreter or resource. Relevant surfaces include services/tasks, scheduled jobs, startup hooks, package/install/update paths, policy helpers, writable search/config/library paths, filesystem permissions, sockets, device interfaces, named pipes and token/credential delegation.

- **Linux:** effective sudo policy (per-command, wildcards, env retention), setuid/setgid binaries and file capabilities, writable service units/timers/cron targets and the scripts they run, PATH and library search order for privileged binaries, writable config consumed by root daemons, Docker/container sockets, kernel version with exploit-reachability honesty, NFS no-root-squash exports, polkit/DBus helpers where present.
- **Windows:** service and task object ACLs and unquoted/writable paths, DLL search order and planting in privileged loads, token privileges (backup, impersonation, debug — each is a proven-capability question), named-pipe impersonation posture, registry autoruns writable by low privilege, installer/update mechanics.
- **macOS:** launchd services/agents/daemons and their plists, privileged helpers/XPC validation of callers, entitlements and code-signing assumptions, TCC-protected data paths, writable app/support locations used by privileged components.

Research the specific build's semantics rather than applying a generic command list. Enumeration helpers (LinPEAS/WinPEAS-class, Seatbelt, accesschk, sudo parsers) produce candidates; every candidate still needs the controlled proof: your benign input changed a privileged outcome. A world-writable file is not privilege escalation without a privileged consumer. A privileged process reading attacker-controlled config may be more valuable than a known-kernel exploit that cannot reach the affected feature. Prove the minimum benign privileged effect when allowed; don't modify core system state just to obtain an impressive shell.

## Native-code research

Begin with reachable attacker inputs and lifetime/ownership assumptions. Inspect sizes/counts/offsets, arithmetic conversion, signedness, alignment, object lifetime, use-after-free, out-of-bounds accesses, format strings, parsing/state errors, race/locking, FFI and safe/unsafe boundaries. Trace validation across wrappers, not just dangerous function names.

Workflow that finds real bugs: (1) attack-surface the binary — every file/message/IPC input, its parser, its privilege; (2) read the parser for trust assumptions (lengths believed, counts multiplied, state skipped); (3) harness the smallest entry with sanitizers; (4) structure-aware fuzzing with valid seeds; (5) minimize and characterize the primitive. Depth: [novel research](novel-research.md).

For a crash establish input, exact build/hash, harness, sanitizer/stack/exception and repeatability. A crash may be a harness error, assertion, expected rejection, resource exhaustion or memory corruption. Determine the primitive (read/write bounds, controlled address, type confusion) and attacker reachability before claiming code execution. Mitigations and exploitability remain separate questions from bug existence: report bug, primitive, and exploitability as three distinct statements.

## Protocol/state-machine analysis

Write the legal states and transitions, identities bound to the session, framing/canonicalization rules and required replay/freshness properties. Compare specification, reference implementation and observed deployment.

Potential seams include partial reads/writes, fragmentation/reassembly, duplicate/out-of-order messages, retransmission, cross-protocol tunneling, negotiation downgrade, length/encoding disagreement, compression/decompression and renegotiation. Mutate one layer while keeping lower layers valid so the intended code executes. Never attribute a firewall reset to a parser vulnerability without a downstream oracle. Stateful protocol fuzzing mutates sequences, not just messages: skip a handshake step, replay an auth message in a later state, interleave two sessions. Identity binding (is the session's authenticated identity re-checked per state?) is the highest-yield protocol question after framing safety.

## Evidence and closure

Record the exact network origin, identity, protocol negotiation and security context of the successful operation. Verify permission and state boundaries using a second channel where feasible: owned file content, service-side logs, runtime trace or sanitizer—not just tool success text.

Follow a confirmed shared helper/configuration into sibling services, protocol versions, platforms and privileged callers. Reconcile management planes, alternate address families and untested authentication roles with scope. Track and clean up only test-created files, accounts, listeners and processes; preserve audit trails.

## When blocked on hosts and binaries: research the next step

Name the blocker precisely. Service will not talk: research the protocol spec and the implementation's handshake/auth negotiation (many "closed" services open after correct version negotiation). Exploit will not fire: verify build, backports, feature state, and mitigations from vendor advisories, then reproduce in a local replica of the exact build before concluding anything. Parser will not break: move from black-box mutation to structure-aware work — read the state machine, build valid seeds, and fuzz the real parser with sanitizers ([novel research](novel-research.md)); directed and option-aware fuzzing research shows inputs must satisfy option/format gates before deep code is reachable. Privilege path unclear: enumerate the consumer, not the file — research which privileged process reads your controllable input (service configs, update channels, backup agents) and prove the smallest benign effect.

**Field kit.** Local enumeration suites (PEASS-ng: LinPEAS/WinPEAS/MacPEAS-class) surface candidates — every line still needs the privileged-consumer proof. Living-off-the-land references (GTFOBins, LOLBAS-class) explain how signed binaries become execution paths. Watching processes without privilege (pspy-class) reveals root-run jobs. Disassembly and fuzzing harnesses follow [reverse engineering and malware analysis](reverse-malware.md) and [novel research](novel-research.md).

**Signature moves practitioners try early:** full-port plus top-UDP sweep with negotiated banners; default-credential checks only where lockout-safe and agreed; share/DB/queue canary writes to prove data-plane access; local enumeration suite output triaged to privileged consumers; watching root cron/process activity without privilege to spot hijackable jobs; GTFOBins/LOLBAS lookup for every sudo/SUID/service binary found.

## Research shelf (open these when stuck)

- [HackTricks Linux/Windows privilege escalation](https://hacktricks.wiki/en/linux-hardening/privilege-escalation/index.html) — per-OS escalation catalog.
- [GTFOBins](https://gtfobins.github.io/) and [LOLBAS](https://lolbas-project.github.io/) — signed-binary abuse paths for found sudo/SUID/service binaries.
- [PEASS-ng](https://github.com/peass-ng/PEASS-ng) — enumeration method and check catalog.
- Vendor advisories and protocol RFCs/specs for the exact service build in front of you.
