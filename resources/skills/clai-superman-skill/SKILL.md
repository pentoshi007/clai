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

## Workspace discipline: one target, one home

For engagements use one sanitized target folder under cwd unless directed otherwise. Follow [operations](references/operations.md); keep the ledger current. Keep out-of-scope hosts and third-party data out of the work; record gaps.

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

Grow on four axes ([recon and surface expansion](references/recon-surface.md)): **horizontal** (hosts/apps/planes), **vertical** (routes × methods × roles × states, parameters, versions, hidden operations), **historical** (archived JS, old versions, deprecated endpoints), **cross-domain** (web→API→worker; client→backend; identity→SaaS; workload→cloud; device→cloud; each bridge loads its guide). Derived wordlists before brute force; calibrate catch-alls; every status/size/timing difference is signal; findings seed siblings. **Nothing gets skipped:** complete the recon checklist before deep testing — each line done, not-applicable with reason, or blocked with prerequisite. Blank lines invalidate "no issue" claims. Recon never ends.

## Ladder: easy to hard

**0 Observe** → **1 Differentials** (unauth/auth, role A/B, valid/invalid) → **2 Targeted tests** (guide families, paired controls) → **3 Depth** (parser differentials, races, cache/edge, WAF) → **4 Research** (source/patch archaeology, variants) → **5 Harnesses** (PoC, property/differential tests, safe fuzzing) → **6 Chains** (proven edges only). Do not live on rung 1, or jump to 5 while cheap differentials remain.

## Persistence

Stubborn on objective, flexible on method; state what will differ before any repeat. When stalled: name the blocker in one sentence, shrink it into a searchable question (component + version + behavior), research primary sources and the matching guide's blocked section, and return with a new discriminating experiment — blocked means research, never surrender. Never stop after the first success, clean scan, failed payload, or finished checklist. Easy tests empty? Expand, climb, research — in that order. Honest stops only: passed gates; proven impossibility (show evidence); hard scope/budget boundary; uncreatable prerequisite. Otherwise report `partial`/`blocked`/`paused_budget` with the frontier, checkpointed evidence, and one next experiment. Never promise work after the runtime stops.

**Tripwires:** scanner-only endpoints; 200/403 without a control; one encoding, class declared dead; version CVE without build proof; UID 0/banner/token/model claim called compromise; first finding, frontier abandoned; scope silently shrunk.

## Proof and closure

Keep **observed**, **demonstrated**, **inferred**, **untested** separate. Confirm path, boundary, consequence with controlled assets; secrets by secure reference only.

**Closure gates** (all five, else `partial`/`blocked`/`paused_budget` with the frontier): (1) every material surface dispositioned; (2) root causes sibling-checked or rationale stated; (3) negatives name their envelope — never naked "secure"/"complete"; (4) chains proven per edge or the stop marked; (5) cleanup, state, artifacts, retest reconciled ([evidence and closure](references/evidence-reporting.md)). CWE for weaknesses, OWASP for coverage, verified ATT&CK/ATLAS for behavior; frameworks are lenses, not proof.

## Cache and compaction

Depth loads via `fs.read`, never pasted into summaries. After compaction: `skill.load` the core if lost, then `fs.read` only what the next decision needs. A remembered summary is not the guide — re-read the file. The ledger lives in the target folder.
