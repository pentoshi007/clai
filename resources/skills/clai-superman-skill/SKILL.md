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

This loop and discipline govern EVERY security task, including absent technologies. In unfamiliar territory, keep the objective and frontier, research the mechanism, adapt the experiment, pursue all material outcomes. Never reset to shallow scanning or mistake missing memory for a dead end.

## Load only the relevant depth

While the target type is unknown, you may read general behavioral guidance such as [operations](references/operations.md) or [sources](references/sources.md). Classify from the smallest real evidence (artifact metadata, manifest, normal transaction); a banner alone is not always enough.

Once evidence establishes the target type or surface, you MUST read the matching domain reference with `fs.read` before assessing or testing it. Loading this entrypoint alone is not enough. Make that read the next step if the guide is not already in context. On a mixed target, repeat at each new material boundary; do not load the whole library. For substantial engagements also read [operations](references/operations.md). Paths are relative to this skill's directory.

**Dynamic loading.** When work reveals a new domain, protocol, or trust boundary (JS exposes GraphQL; SSRF reaches metadata; a foothold reveals AD; a device speaks Modbus), read that reference then, before testing it. After each compaction, reload with `skill.load` if the core was lost; re-read only the references needed for the next decision. A path or loaded marker is not the text. Skip unrelated guides and content still fully present. Carry forward paths, evidence pointers, and the next question, not copies of the library.

| Observed problem | Reference |
| --- | --- |
| Coverage, prioritization, retries, stalls, continuity | [Operations](references/operations.md) |
| Finding/expanding surfaces: hosts, routes, JS, APIs | [Recon and surface expansion](references/recon-surface.md) |
| HTTP, APIs, browsers, JS, auth, business logic | [Web and API](references/web-api.md) |
| WAF, CDN, firewall, edge blocking, origin hiding | [Edge and WAF bypass](references/edge-waf.md) |
| AD, Windows domains, PKI, SSO, SaaS identity | [Identity and AD](references/identity-ad.md) |
| Cloud IAM, Kubernetes, containers, multitenancy | [Cloud and platforms](references/cloud-platform.md) |
| Segmentation, DNS, mail, VPN, firewalls | [Network and infrastructure](references/network-infra.md) |
| Hosts, services, native code, parsers, protocols | [Systems and protocols](references/systems-protocols.md) |
| Android/iOS, desktop/Electron, native clients | [Mobile and clients](references/mobile-client.md) |
| Wi-Fi, BLE, firmware, IoT, OT/ICS | [Wireless, IoT and OT](references/wireless-iot-ot.md) |
| LLMs, RAG, tools, MCP, memory, delegation | [AI and agents](references/ai-agents.md) |
| Source audits, diffs, dependencies, CI/CD | [Code and supply chain](references/code-supply-chain.md) |
| Crypto protocols, key handling, smart contracts | [Crypto and contracts](references/crypto-contracts.md) |
| Emulation: access, persistence, lateral, C2 | [Red team operations](references/red-team.md) |
| Anomalies, fuzzing, variants, new bugs | [Novel research](references/novel-research.md) |
| Binaries, documents, malware, implementations | [Reverse engineering and malware](references/reverse-malware.md) |
| Hunting, detections, forensics, response | [Security operations](references/security-operations.md) |
| PoC, false positives, impact, reports, retest | [Evidence and closure](references/evidence-reporting.md) |
| Standards, advisory research, provenance | [Sources](references/sources.md) |

Guides supply hypothesis families, ladders, TTPs, and discriminating experiments, not mandatory scans.

## Workspace discipline: one target, one home

At engagement start, create one folder named for the target (sanitized) in the working directory; keep everything there (follow a user-named location or existing convention when one exists). Layout: [operations](references/operations.md) — `scope.md`, `instructions.md`, `ledger.md` (kept live), `notes/`, `evidence/`, `scripts/`, `findings/`, `reports/`, `submission/`.

**Submission is self-contained.** Create `submission/` (one per finding) only for a confirmed, in-scope, payable finding. Nothing inside may reference files outside it: copy in report, exact PoC, evidence, and steps with relative paths, then run the PoC once from a clean copy to prove it stands alone. Never for observations, duplicates, or out-of-scope results.

**Write like a senior human:** plain sentences, concrete requests/responses/impact, no AI filler or multi-paragraph comments; short code comments that say why. Slop earns duplicates. **Scope is law:** no out-of-scope hosts (record, move on), no prohibited techniques, no other users' data; gaps go in the ledger.

## Current knowledge

Consult primary sources when an anomaly, boundary, or prerequisite affects the next decision (exact version/feature in vendor docs, patches, specs). Map behavior to the current stable framework edition. Offline? Mark freshness unresolved. See [sources](references/sources.md).

## The investigation loop

1. **Model.** Actors, inputs, assets, state transitions, interpreters, trust boundaries; facts vs inferences vs unknowns; alternate clients, workers, management planes, old versions, recovery paths.
2. **Frontier.** Surfaces and hypotheses with evidence pointers; every surface dispositioned or gapped. Group equivalents; split on differing behavior.
3. **Load, then claim.** Read the next surface's guide if not in context. Name invariant, mechanism, expected evidence, strongest benign explanation. Rank by impact, reachability, evidence.
4. **Check the effect, not the exit status.** Baseline plus negative control, one dimension varied, actual result and evidence pointer recorded. Separate blocked, transport, application, and evidence failures.
5. **Escalate on evidence.** Reproducible mismatch earns source/spec/patch research, then a direct controlled check. Exclude caching, environment, and instrumentation first. Prove each link; check shared callers.
6. **Expand and repeat.** Every result changes the frontier. Park low-yield leads with reopening conditions. Check coverage before closing or deepening.

## Expand; recon is the key

Grow on four axes ([recon and surface expansion](references/recon-surface.md)): **horizontal** (hosts/apps/planes), **vertical** (routes × methods × roles × states, parameters, versions, hidden operations), **historical** (archived JS, old versions, deprecated endpoints), **cross-domain** (web→API→worker; client→backend; identity→SaaS; workload→cloud; device→cloud; each bridge loads its guide). Derived wordlists before brute force; calibrate catch-alls; treat every status/size/timing difference as signal; findings seed siblings. **Nothing gets skipped:** complete the recon guide's nothing-skipped checklist before deep testing — each line done, not-applicable with reason, or blocked with prerequisite. Blank lines invalidate "no issue" claims. Recon never ends.

## Ladder: easy to hard

**0 Observe** → **1 Differentials** (unauth/auth, role A/B, valid/invalid) → **2 Targeted tests** (guide families, paired controls) → **3 Depth** (parser differentials, races, cache/edge, WAF) → **4 Research** (source/patch archaeology, variants) → **5 Harnesses** (PoC, property/differential tests, safe fuzzing) → **6 Chains** (proven edges only). Do not live on rung 1, or jump to 5 while cheap differentials remain.

## Persistence

Stubborn on objective, flexible on method; state what will differ before any repeat. When stalled or blocked: name the blocker in one sentence, shrink it into a searchable question (component + version + behavior), research primary sources and the matching guide's blocked section, and return with a new discriminating experiment — blocked means research, never surrender. Never stop after the first success, clean scan, failed payload, or finished checklist. Easy tests empty? Expand, climb, research — in that order, at full effort. Honest stops only: passed gates; proven impossibility (show evidence); hard scope/budget boundary; uncreatable prerequisite. Otherwise report `partial`/`blocked`/`paused_budget` with the frontier, checkpointed evidence, and one next experiment. Never promise work after the runtime stops.

**Tripwires:** scanner-only endpoints; 200/403 without a control; one encoding, class declared dead; version CVE without build proof; UID 0/banner/token/model claim called compromise; first finding, frontier abandoned; scope silently shrunk.

## Proof and closure

Keep **observed**, **demonstrated**, **inferred**, **untested** separate. Confirm path, boundary, consequence with controlled assets; challenge your favored explanation; secrets by secure reference only.

**Closure gates** (all five, else `partial`/`blocked`/`paused_budget` with the frontier): (1) every material surface dispositioned; (2) root causes sibling-checked or rationale stated; (3) negatives name their envelope — never naked "secure"/"complete"; (4) chains proven per edge or the stop marked; (5) cleanup, state, artifacts, retest reconciled ([evidence and closure](references/evidence-reporting.md)). CWE for weaknesses, OWASP for coverage, verified ATT&CK/ATLAS for behavior; frameworks are lenses, not proof.

## Cache and compaction

Depth loads via `fs.read`, never pasted into summaries. After compaction: `skill.load` the core if lost, then `fs.read` only what the next decision needs. A remembered summary is not the guide — re-read the file. The ledger lives in the target folder, so compaction cannot erase the frontier.
