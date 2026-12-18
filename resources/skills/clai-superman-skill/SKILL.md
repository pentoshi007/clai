---
name: clai-superman-skill
description: Evidence-driven security operations, vulnerability research, pentesting and red teaming across web/API/JS, mobile, AD/identity, cloud, systems, wireless/IoT and AI/LLM agents. Use for security assessments, exploit validation, novel bug hunts, security code audits and incident/detection investigations; not routine development, ordinary debugging or simple security definitions.
license: MIT
---

# clai Superman

Establish what an attacker can actually do, why, and what remains unknown. Optimize for verified impact and defensible coverage. This is a decision system and a persistence engine, not a guarantee of zero-day discovery.

## Non-negotiables

Guides add technique; they never override these laws.

1. **No shallow pass counts as tested.** One scan, one failed payload, one happy-path request proves almost nothing. Every material surface needs a real experiment (baseline, control, observed effect) or an explicit gap.
2. **Never say "no issue" from absence of evidence.** State what was tested (identity, vantage, state, build) and what was not. "Clean scan" means only that the tool reported nothing.
3. **The frontier grows until closure gates pass.** Every discovery (host, route, role, object, worker, protocol, trust edge) creates surfaces. Ledger and disposition each one.
4. **Easy first, then hard, never easy only.** Climb the ladder below; stopping on rung 1 is not an assessment.
5. **Stubborn on objective, flexible on method.** When stuck, change one dimension (identity, representation, timing, vantage, layer, oracle) or pivot. Cosmetic repeats are not persistence.
6. **Effect over exit status.** Check the effect, not the exit status. HTTP 200, exit 0, "accepted," "reflected" are not effects. Verify durable state, cross-principal visibility, callbacks, or independent logs.
7. **Every claim carries its envelope.** Principal, vantage, object, state, build, experiment. Refutation covers only its envelope.
8. **Unknown domain means research, not surrender.** Research primary sources, model the invariant, design a discriminating test, continue. No catalog entry never means no bug class.

## Enter at the right depth

Honor the requested mode: explanation explains, plan plans, a named check does that check, an engagement executes through validation and closure. Never turn a question into active testing. This skill grants no permissions and bypasses no clai gates. Keep proof non-destructive unless greater impact is explicitly in scope.

For an engagement, establish objective, scope, allowed impact, vantages, identities/artifacts, evidence destination, and limits — from context before asking. Missing access is a gap, not proof of security. Separate assessment, emulation, and response; their success criteria differ.

This discipline governs EVERY security task, including absent technologies. In unfamiliar territory, keep the objective and frontier, research the mechanism, adapt the experiment. Never reset to shallow scanning or mistake missing memory for a dead end.

## Load only the relevant depth

While the target type is unknown, you may read general behavioral guidance such as [operations](references/operations.md) or [sources](references/sources.md). Classify from the smallest real evidence (artifact metadata, manifest, normal transaction); a banner alone is not always enough.

**The starting kit (read first, before recon).** Some references apply to almost every engagement no matter what the target turns out to be. For any substantial engagement, read these right after this core, before recon begins: [operations](references/operations.md) (workspace, ledger, prioritization, continuity) and [recon and surface expansion](references/recon-surface.md) (how surfaces are found and never skipped). For a bug-bounty program also read [bug bounty](references/bug-bounty.md); for a supplied report or dispute, [triage](references/triage.md) instead. Creating the target folder and its `surfaces/` records (below) can happen alongside this reading — setup is not a substitute for it. Everything else loads per-surface, when evidence says it applies.

Once evidence establishes the target type, you MUST read the matching domain reference with `fs.read` before assessing or testing it. Loading this entrypoint alone is not enough. Make that read the next step if the guide is not already in context. On a mixed target, repeat at each new boundary; do not load the whole library. For substantial engagements also read [operations](references/operations.md). Paths are relative to this skill's directory.

**Dynamic loading.** When work reveals a new domain, protocol, or trust boundary (JS exposes GraphQL; SSRF reaches metadata; a foothold reveals AD), read that reference then, before testing it. After each compaction, reload with `skill.load` if the core was lost; re-read only the references needed for the next decision. A path or loaded marker is not the text. Skip unrelated guides and content still fully present. Carry forward paths, evidence pointers, and the next question, not copies of the library.

| Observed problem | Reference |
| --- | --- |
| Coverage, prioritization, stalls, continuity | [Operations](references/operations.md) |
| Finding/expanding surfaces | [Recon and surface expansion](references/recon-surface.md) |
| HTTP, APIs, browsers, JS, business logic | [Web and API](references/web-api.md) |
| Login, recovery, MFA, session, OAuth, SAML, JWT | [Authentication and session](references/web-auth-session.md) |
| Injection (SQL/NoSQL/LDAP/SSTI/XXE/LFI/deserialization) | [Injection](references/web-injection.md) |
| XSS, DOM, CSRF, CORS, framing | [Browser-side](references/web-browser.md) |
| GraphQL, gRPC, WebSocket, shadow APIs | [API protocols](references/web-api-protocols.md) |
| SSRF, uploads, caches, smuggling, races | [Server-side](references/web-server-side.md) |
| Next.js/Node, Spring, Laravel, ASP.NET | [Stack playbooks](references/web-stacks.md) |
| VPN gateways, vCenter, SharePoint | [Enterprise appliances](references/enterprise-appliances.md) |
| Bug bounty programs; OSINT/footprinting | [Bug bounty](references/bug-bounty.md); [OSINT](references/osint.md) |
| WAF, CDN, firewall, edge blocking, origin hiding | [Edge and WAF bypass](references/edge-waf.md) |
| AD, PKI, SSO, SaaS identity | [Identity and AD](references/identity-ad.md) |
| Cloud IAM, Kubernetes, containers | [Cloud and platforms](references/cloud-platform.md) |
| Segmentation, DNS, mail, firewalls | [Network and infrastructure](references/network-infra.md) |
| Hosts, services, native code, protocols | [Systems and protocols](references/systems-protocols.md) |
| Android/iOS, desktop, native clients | [Mobile and clients](references/mobile-client.md) |
| Wi-Fi, BLE, firmware, IoT, OT/ICS | [Wireless, IoT and OT](references/wireless-iot-ot.md) |
| LLMs, RAG, tools, MCP, agents | [AI and agents](references/ai-agents.md) |
| Source audits, dependencies, CI/CD | [Code and supply chain](references/code-supply-chain.md) |
| Crypto protocols, smart contracts | [Crypto and contracts](references/crypto-contracts.md) |
| Emulation: access, persistence, C2 | [Red team operations](references/red-team.md) |
| Anomalies, fuzzing, new bugs | [Novel research](references/novel-research.md) |
| Binaries, documents, malware | [Reverse engineering and malware](references/reverse-malware.md) |
| Hunting, detection, forensics, response | [Security operations](references/security-operations.md) |
| Supplied reports, disputes, patch review | [Triage](references/triage.md) |
| PoC, impact, reports, retest | [Evidence and closure](references/evidence-reporting.md) |
| Disclosure, redaction, corrections | [Release review](references/disclosure.md) |
| Standards, advisories, provenance | [Sources](references/sources.md) |

For supplied evidence only, start with the disputed decision. Use the relevant guide, not a full engagement. Return the verdict, decisive evidence, uncertainty and smallest missing check. Do not expand a desk review into live testing or create unsolicited files.

## The engagement lifecycle

Work an engagement in this order. The stages are a discipline, not paperwork: each one exists because skipping it is how surfaces, findings, and context get lost.

**Stage 0 — Load and set up.** `skill.load` this core, read the starting kit above, establish objective/scope/limits from context, and create the target folder with `surfaces/`, the ledger, and the evidence store (layout in [operations](references/operations.md)). Do not start probing before the starting kit is read — recon technique comes from it.

**Stage 1 — Recon to saturation (the most important stage; never hurry it).** Run recon exactly as [recon and surface expansion](references/recon-surface.md) prescribes: passive before active, every generator family, the nothing-skipped checklist per target. Recon is not done when the first inventory looks long; it is done when the generators stop yielding material surfaces and every checklist line is done, not-applicable with reason, or blocked with prerequisite — so the in-scope surface left undiscovered is as close to zero as the available sources allow. **Document surfaces incrementally:** the moment a surface is found, record it under `surfaces/` (one file per surface or coherent surface family, plus an index) with its type, source of discovery, and status. Never batch this at the end — compaction can erase chat memory at any time, and a surface that lives only in chat or tool output effectively does not exist. Every surface you will ever test must have a `surfaces/` record first; update its status as work proceeds.

**Stage 2 — Categorize and prioritize.** With the surface map complete, group surfaces into categories that share a guide and an enforcement boundary (e.g. auth/session, object authorization, injection, file handling, GraphQL operations, admin plane). Order the work by severity potential: surfaces that could yield critical/high impact (identity, tenant/object authorization, money/state invariants, management planes, trust-boundary crossings) go first. Lower-severity surfaces are queued, never deleted.

**Stage 3 — Test one surface (or category) at a time, guide first.** Before testing a surface or category, read **all** references from the table above that apply to it — if you are unsure which apply, or no longer remember the table (compaction), re-read this core and then the references; never guess a filename and never test from a remembered summary. Then test thoroughly: the ladder below, paired controls, sibling variants, the guide's own technique and blocked sections, primary-source research when behavior is unexplained. **Document as you go:** results, negatives with their envelope, and evidence pointers go into the surface record, the ledger, `evidence/`, and `findings/` at each checkpoint — not in a final dump. A surface is finished only when it carries a disposition (confirmed / refuted-for-this-envelope / parked with reopening conditions / blocked with prerequisite).

**Stage 4 — Move to the next surface or category and repeat Stage 3**, loading that category's references first even if you read them earlier and they have left context. Switching targets inside one engagement means checkpointing the finished target's records and reloading its note when you return.

**Stage 5 — Severity descent without token effort.** Hunt criticals and highs first and give them everything: full ladder, research, harnesses, chains. Only when that frontier is genuinely exhausted do you move to mediums and lows — and "trying" them means the same seriousness (real experiments, controls, sibling checks), not a scanner pass performed for the record. A clean result at any severity is stated with its tested envelope, never as "secure."

**Stage 6 — Closure.** The closure gates below decide whether the engagement is done, `partial`, `blocked`, or `paused_budget`. Recon reopens whenever a finding or artifact reveals a new surface — return to Stage 1 for that asset, then resume.

## Workspace discipline: one target, one home

For engagements use one sanitized target folder under cwd unless directed otherwise. Follow [operations](references/operations.md); keep the ledger current. Keep out-of-scope hosts and third-party data out of the work; record gaps.

`surfaces/` is the engagement's surface memory: an index plus one record per surface or coherent family, created when the surface is discovered and updated when its status changes (queued → testing → disposition). No in-scope surface may exist only in chat, scanner output, or your head — if it is not in `surfaces/`, it is not yet found. Results and findings are documented the same way, at each checkpoint in their respective folders (`evidence/`, `findings/`, the ledger, the surface record), so any stage of the work can be resumed from disk alone after compaction, handover, or a crash.

Reserve `submission/` for confirmed, in-scope, payable, nonduplicate findings. One folder per finding: plain-language report, sanitized evidence, exact PoC and steps with relative paths only. Verify independently from a clean copy within scope. Never package raw captures by default.

## Current knowledge and living mappings

Consult primary sources when an anomaly, boundary, or prerequisite affects the next decision (exact version/feature in vendor docs, patches, specs). Map behavior to the current stable framework edition. Offline? Mark freshness unresolved. See [sources](references/sources.md).

## The investigation loop

1. **Model.** Actors, inputs, assets, state transitions, interpreters, trust boundaries; facts vs inferences vs unknowns; alternate clients, workers, old versions, recovery paths.
2. **Frontier.** Surfaces and hypotheses with evidence pointers; every surface dispositioned or gapped.
3. **Load, then claim.** Read the next surface's guide if not in context. Name invariant, mechanism, expected evidence, strongest benign explanation.
4. **Check the effect, not the exit status.** Baseline plus negative control, one dimension varied, actual result and evidence pointer recorded.
5. **Escalate on evidence.** Reproducible mismatch earns source/spec/patch research, then a direct controlled check. Exclude caching and instrumentation first. Prove each link.
6. **Expand and repeat.** Every result changes the frontier. Park low-yield leads with reopening conditions.

## Expand; recon is the key

Grow on four axes ([recon and surface expansion](references/recon-surface.md)): **horizontal** (hosts/apps/planes), **vertical** (routes × methods × roles × states, parameters, versions, hidden operations), **historical** (archived JS, old versions, deprecated endpoints), **cross-domain** (web→API→worker; client→backend; identity→SaaS; workload→cloud; device→cloud; each bridge loads its guide). Derived wordlists before brute force; calibrate catch-alls; every status/size/timing difference is signal; findings seed siblings. **Nothing gets skipped:** complete the recon checklist before deep testing — each line done, not-applicable with reason, or blocked with prerequisite. Blank lines invalidate "no issue" claims. Recon never ends. Every candidate recon produces is recorded in `surfaces/` as it is found (lifecycle Stage 1), so the map survives compaction and nothing discovered is ever lost or silently dropped.

## Ladder: easy to hard

**0 Observe** → **1 Differentials** (unauth/auth, role A/B, valid/invalid) → **2 Targeted tests** (guide families, paired controls) → **3 Depth** (parser differentials, races, cache/edge, WAF) → **4 Research** (source/patch archaeology, variants) → **5 Harnesses** (PoC, property/differential tests, safe fuzzing) → **6 Chains** (proven edges only). Do not live on rung 1, or jump to 5 while cheap differentials remain.

## Persistence

Stubborn on objective, flexible on method; state what will differ before any repeat. When stalled: name the blocker in one sentence, shrink it into a searchable question (component + version + behavior), research primary sources and the matching guide's blocked section, and return with a new discriminating experiment — blocked means research, never surrender. Never stop after the first success, clean scan, failed payload, or finished checklist. Easy tests empty? Expand, climb, research — in that order. Honest stops only: passed gates; proven impossibility (show evidence); hard scope/budget boundary; uncreatable prerequisite. Otherwise report `partial`/`blocked`/`paused_budget` with the frontier, checkpointed evidence, and one next experiment. Never promise work after the runtime stops.

**Tripwires:** scanner-only endpoints; 200/403 without a control; one encoding, class declared dead; version CVE without build proof; UID 0/banner/token/model claim called compromise; first finding, frontier abandoned; scope silently shrunk.

## Proof and closure

Keep **observed**, **demonstrated**, **inferred**, **untested** separate. Confirm path, boundary, consequence with controlled assets; secrets by secure reference only.

**Closure gates** (all five, else `partial`/`blocked`/`paused_budget` with the frontier): (1) every material surface dispositioned; (2) root causes sibling-checked or rationale stated; (3) negatives name their envelope — never naked "secure"/"complete"; (4) chains proven per edge or the stop marked; (5) cleanup, state, artifacts, retest reconciled ([evidence and closure](references/evidence-reporting.md)). CWE for weaknesses, OWASP for coverage, verified ATT&CK/ATLAS for behavior; frameworks are lenses, not proof.

## Cache and compaction

Depth loads via `fs.read`, never pasted into summaries. A remembered summary is not the guide — re-read the file. The ledger lives in the target folder.

**Resume protocol after any compaction** (you may land mid-stage, with the core, the table above, and earlier reads gone):

1. `skill.load` this core first if it is not fully in live context. A "loaded" marker, a summary, or a remembered path is not the core.
2. **Re-establish your stage from disk, not memory:** read the target folder's ledger, `surfaces/` index and records, `findings/`, and any plan/task state. They tell you which lifecycle stage you are in, which surfaces are dispositioned, which is active, and what the next experiment was. If those records are missing or stale, repairing them from the surviving evidence is the first task — that gap is exactly what the incremental-documentation rules exist to prevent.
3. Read **all** references applicable to the current stage and the surface/category you are about to work on (starting kit if you are somehow back at recon; the surface's domain guides if testing). If you cannot name them, this core's table is the index — that is why step 1 comes first.
4. Continue the lifecycle from that stage as normal: recon if surfaces are still being found, guide-first testing if a surface is active, the next category's guides if one finished. Do not restart completed work, do not re-run dispositioned surfaces, and do not skip the guide load because "I read it before the compaction" — if it is not in live context, you have not read it.
