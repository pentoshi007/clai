# Evidence, false-positive challenge and closure

Use when a lead becomes a finding, an exploit chain is claimed, or the engagement is approaching closure. Scale the artifact to the task. A narrow answer may belong in chat; create a report file when requested or when the engagement deliverable calls for it, not as an automatic side effect of a question. Everything lives in the target folder defined by the core skill: `evidence/`, `findings/`, `reports/`, and the self-contained `submission/` when a finding is ready.

## Evidence ladder

Keep these levels separate:

1. **Signal:** banner, scanner alert, reflection, crash, unusual response, graph edge or suspicious source pattern.
2. **Mechanism:** the input/state reaches the responsible component and the suspected validation/authorization/state assumption fails.
3. **Security consequence:** an attacker under the stated capabilities crosses a protected boundary or violates a security property.
4. **Bounded impact:** the effect is independently observed and contextualized; potential broader harm is explicitly inferred or untested.
5. **Reproducibility:** another operator can reproduce the claim under documented conditions without guessing missing prerequisites.

A source-level finding can establish a real defect while remote deployment remains unverified. An interrupted exploit can establish a partial chain. Report those accurately instead of promoting them to demonstrated compromise or discarding useful evidence entirely.

## Capture only what proves the claim

For HTTP preserve method/URL, relevant headers, body, status, redirect chain, cookies/auth context by secure reference, raw response and actual state/callback evidence. Avoid browser-readable extraction when comments, scripts or exact headers matter. Record disabled TLS verification and how routing/virtual-host/SNI was established.

For native/mobile/runtime work preserve artifact hash/build, platform, input/state, principal/process context, minimal trace/stack and observed effect. For cloud/AD preserve actual identity/session and effective policy context. For stochastic AI tests record relevant history/configuration, retrieved artifacts, exact tool calls and successes/trials.

Record timestamp/timezone, environment/version, tool options, capture truncation, relevant sampling and artifact path/hash. Screenshots illustrate; raw transactions, inputs, state and traces make reproduction possible. Never fabricate missing output, exit status, privilege, callbacks or data. When a proxy or rewriter modified a request, the rewritten bytes are not target truth — keep the provenance and prefer the target's own recorded response as the evidence.

Use secure storage and redacted report excerpts. Do not put secrets in command arguments, public reports, reusable instructions or model context. A unique canary or metadata proof is usually preferable to real sensitive data. Respect retention and do not upload client artifacts to public sandboxes without permission.

## False-positive challenge

Before confirming, argue the opposite case along five axes: **reachability** (can a real attacker get there?), **preconditions** (does exploitation need an unrealistic starting position?), **downstream controls** (does something between trigger and goal block the impact?), **scope** (is the affected asset inside the authorized scope?), and **simpler explanation** (is there a benign reason for the observation?). Eliminations need evidence at the same bar as confirmations — cite the specific request, response or control that kills the candidate; "probably validated downstream", "looks by design" or "internal only" eliminate nothing.

Before confirming, answer the questions relevant to this mechanism:

- Is this the intended target/service/build, not a proxy, challenge, error template or stale local replica?
- Does the attacker actually control the triggering input/state and reach the path under the reported privilege?
- Is the claimed boundary supposed to hold, or is this an intentionally granted feature/admin power?
- Did the valid baseline work and the negative control behave differently?
- Could caching, shared state, redirects, reflection, test instrumentation or preexisting data explain the signal?
- Was the security effect independently observed, not just claimed by the tool/model or inferred from a response code?
- Do sanitization, a dominating check, a transaction, permissions, mitigation or unreachable feature defeat the path?
- Can a fresh controlled state reproduce the effect? If nondeterministic, are the observed conditions and trial counts stated? When you believe a finding is confirmed, re-trigger it through a different path or an independent command instead of restating the first evidence — a self-check that repeats the same request proves nothing new.
- Does the conclusion depend on an unproved chain edge, unrealistic capability, unavailable role or destructive assumption?

When evidence conflicts, use [triage](triage.md) to separate contradicted claims from missing evidence. Before sharing, use [release review](disclosure.md) for duplicate handling, redaction and corrections. Match known issues by cause and fix, not title alone.

## Finding quality gates (calibrate before confirming)

Apply these before a candidate becomes a confirmed finding; they complement the false-positive challenge above.

- **End-to-end attacker outcome.** The PoC must show the attacker's goal achieved (unauthorized data actually returned, the injected command actually executing with output, another principal's resource actually read or modified), not merely that a vulnerable pattern exists or a vulnerable code path ran. When the mechanism fires but a downstream control blocks the goal, record a hardening note, not a finding.
- **Measured impact.** State the attacker outcome as a number with its denominator ("3 of 20 payload variants returned other-tenant rows; 17 rejected"; "commands executed: 2, output returned: yes") and what the defense blocked. "The attacker can dump the table" is a claim; a measured count is evidence. If no number is obtainable, record what was attempted and why it is not measurable.
- **Proof basis label.** Every finding states one of: `executed-live` (triggered against the real target), `executed-lab` (reproduced in a controlled replica) or `static-analysis-unexecuted`. Executed outranks static; anything never triggered is potential/suspect, never confirmed.
- **Testing bounds.** State-changing requests are in bounds when they are the finding's mechanism. Prove the mechanism on your own objects or accounts first, then confirm cross-entity reach on at most three non-owned objects with the smallest request that demonstrates the boundary; prefer reversible values, restore originals where possible, and record every touched object ID in the evidence.
- **Counterevidence and confidence rationale.** When confidence is not high, write what you tested that did not work and why the conclusion still holds. Both are optional fields in a report, never a reason to withhold a proven finding — and never a substitute for proof.
- **Priority discipline.** Low-impact oracles (account-existence checks, username enumeration, response-timing differences) and low-yield misconfigurations (permissive CORS alone) are not standalone findings; record them only when they directly chain into account takeover, authentication bypass, or mass data exposure.
- **Duplicate handling.** Before registering, run [duplicate checking](duplicate-checking.md) across local findings, program known issues, disclosed reports, advisories and changelogs by root cause, endpoint and parameter, and record the comparison and one-fix analysis. The same defect again extends that finding's evidence; a genuinely distinct entry point, parameter or privilege level is its own finding.
- **Program acceptance match.** Map the finding to the program's own accepted vulnerability class and impact examples (from the description, severity taxonomy, reward table or VRT). In-scope is not automatically payable: if the demonstrated impact does not match an accepted class, record it as an observation or chain fuel and note what stronger impact would make it payable, rather than submitting a likely not-applicable report.
- **Zero findings is a valid outcome.** Never soften these gates to manufacture output; a precise negative ("class X tested across surfaces Y with method Z; clean") recorded as a fact is real work.

## Minimal safe PoC

A PoC should include setup, controlled identities/objects, exact input/sequence, expected legitimate behavior, observed unauthorized behavior and cleanup. It should do only enough to demonstrate the property. Prefer one owned record, one harmless execution marker, one canary file or a read-only identity/capability check to dumping data or modifying production controls.

Include negative and legitimate controls and describe external callbacks or test infrastructure. Prevent retries from multiplying state changes. Document rate/concurrency and stop conditions for stateful tests. If execution would exceed scope or allowed impact, supply the established evidence and label the remaining consequence untested rather than executing it anyway.

For chains, document each edge's input capability, preconditions, action, result and proof. Show that adjacent edges are compatible. Clearly mark where a chain stops; a plausible endpoint is not a demonstrated endpoint.

Persist every confirmed finding as a replayable artifact (the exact request or curl command, or the captured exchange) and mark whether it is safe to re-run or one-shot (nonce- or state-dependent), so retests and the reporter can re-verify it. When evidence is bound or versioned (an `evidence_version`-style field), re-read the current binding and version before editing; a version conflict means the evidence changed — refetch and retry instead of overwriting. Report evidence quotes verbatim from the captured proof response (whitespace-normalized); never paraphrase or invent one.

Write PoCs as standalone, runnable scripts a reviewer can execute without your machine: pinned dependencies or stdlib only, configuration at the top (base URL, tokens by placeholder), deterministic steps with clear pass/fail output, and cleanup. Write scripts and reports like a human engineer: short comments that explain a non-obvious choice, no multi-line comment blocks, no AI filler. **The submission folder is sealed:** the reviewer has no access to anything outside `submission/`, so every script, report and attachment must reference only files inside its finding folder with relative paths — never workspace notes, `evidence/`, `findings/`, absolute local paths, private URLs, or files from your machine. Vendor fixtures, payloads and helpers into the folder, then test the final script once from a clean copy of `submission/`, exactly as the reviewer will.

## Capture hygiene while proving

Evidence is captured live, so hygiene happens at capture time, not in a cleanup pass afterward. Keep two classes separate: restricted originals (full captures, real identifiers, secret material — stored per engagement rules) and release derivatives (redacted, minimized). While capturing: prefer your own test accounts/objects so most exhibits contain no third-party data at all; capture in proof order (baseline → control → effect → independent confirmation) so the sequence itself tells the story; and never let credentials, session values, or other customers' data ride along in screenshots, proxy exports, or console snippets destined for a report. Detailed redaction mechanics: [release review](disclosure.md).

**Deepen before you file.** A confirmed primitive is the start of the report, not the end: run the completion-rule chains ([operations](operations.md#completion-rules-for-confirmed-primitives)), sweep siblings for the same root cause, and push for deeper impact, related privileges and escalation chains (SQLi → file read/write → RCE, XSS → account takeover, SSRF → metadata → cloud credentials). Report the deepest impact you actually proved, then continue to the next untested surface with the same intensity.

## Writing reports humans respect

Bug-bounty and client reviewers triage in minutes. Earn the read:

- **Title states the bug, not the category.** "Tenant B can export Tenant A's invoices via POST /exports after revocation" beats "Broken Access Control."
- **First paragraph:** what breaks, who can do it, what they get. Impact before mechanism.
- **Reproduction:** numbered steps with exact requests; a reviewer following them hits the bug without improvisation. Include account setup and object creation, not just the magic request.
- **Evidence:** the smallest request/response excerpts that prove baseline, attack, and durable effect, plus the PoC script. Redact cleanly; never redact the part that proves the point.
- **Impact, honestly bounded:** demonstrated impact, then separately what it plausibly enables. One record read proves the boundary; do not claim the whole database without proof.
- **No slop.** Plain human language. No padded background, no restating the title three ways, no speculative severity theater, no AI-sounding filler ("it is important to note," "furthermore"), no multi-line comment banners in scripts. Use short human comments only where they help. If a sentence can be cut without losing reproduction or judgment, cut.

For each confirmed finding provide:

- Title, affected asset/interface/build and status/confidence.
- Scope-and-acceptance proof: exact in-scope asset/surface, verbatim allow rule, accepted vulnerability class and demonstrated impact, plus exclusions, known issues and duplicates checked.
- Attacker prerequisites and violated security boundary.
- Reproduction with minimal inputs and expected versus actual behavior.
- Evidence references and relevant redacted excerpts.
- Demonstrated impact, clearly separated inferred consequences and limits.
- Severity rationale and verified classification if used.
- Root cause, concrete remediation and verification criteria.
- Related variants/chains, cleanup and retest status.

**Submission readiness check.** Finding in scope and allowed by program rules? Does it match an accepted class and impact example in the program's own description or taxonomy? Preconditions an ordinary eligible attacker holds? PoC reruns clean from the `submission/` folder alone, with no references or paths outside `submission/` (the reviewer has no access to the workspace)? Duplicates searched via [duplicate checking](duplicate-checking.md)? Impact claimed equals impact proven? Record the scope-and-acceptance proof in the surface record, ledger and finding folder — exact in-scope asset/surface, verbatim scope rule it satisfies, the program's accepted class/impact wording it matches, demonstrated impact, and exclusion, known-issue, duplicate-check and known-invalid checks — so a valid in-scope finding is not misread as out of scope or non-impacting and marked "Not Applicable". If it may still be judged not applicable, record why and what stronger impact or chain would change that. Only then does the finding move to `submission/`, one folder per finding.

## Severity and classification

Explain likelihood/preconditions and business/technical impact separately. Distinguish exposure, weakness, exploitability and risk. Use the engagement's requested scoring standard; if none is specified and a score is useful, use the current applicable CVSS guidance and a verified calculator rather than guessing a number.

When publishing CVSS, provide version, nomenclature/metric groups, score, vector and rationale for non-obvious metrics. CVSS is owned by FIRST and used by permission. A Base score communicates intrinsic severity, not the organization's complete risk; incorporate environment and threat context separately. Do not transfer a vendor score unchanged when the demonstrated conditions differ. In bounty contexts, argue severity from the program's own impact examples first; CVSS second.

Use specific CWE and framework identifiers only after checking their definitions and fit. ATT&CK/ATLAS describes behavior; OWASP lists/control standards guide relevant tests; neither proves exploitability. Novel behavior may need a narrative instead of a forced identifier.

Group manifestations by root cause and remediation while preserving materially different impacts. Don't inflate severity or finding count because several tools reported the same issue. Hardening opportunities and architectural trust assumptions should not be disguised as confirmed exploit findings.

## Report contract

At engagement level provide objective/scope, assessment period/vantages, tested identities and material surfaces, sampling rationale, findings, control observations, limitations, unresolved leads and next actions. A truthful negative assessment says "no issue demonstrated within these tests," not "no vulnerabilities exist."

## Cleanup and retest

Reconcile all test-created accounts/files/objects, listeners/processes, credentials/certificates, ACL/config changes, test AP/device state and external infrastructure. Remove/revoke only engagement-owned state according to the agreed procedure; preserve audit trails and evidence. Record what was actually cleaned and what an owner must still do.

Retest the original case on the remediated build with comparable identity, state and vantage. Test a legitimate baseline plus relevant sibling/alternate path. Distinguish **fixed**, **partially fixed**, **still reproducible**, **not reproducible under current conditions**, and **blocked/untested**. Failure to reproduce without the original prerequisites does not prove a patch.

## Final reconciliation

Compare scope and objectives against the ledger: assets, services, identities, tenants, features, states, trust boundaries, versions, observed anomalies and chain edges. Every material unresolved item needs a disposition and reason. Make budget exhaustion, absent credentials/hardware, unavailable services and forbidden impact visible.

Declare completion only for the stated assessment boundary and evidence. If stopped early, use an honest status such as `partial`, `blocked` or `paused_budget`, name remaining work and preserve a concrete resumption point. Never hide unfinished testing behind a polished report.

## When blocked on proof: research the next step

A finding you cannot prove is a lead, and leads have a research path. Effect invisible: find a better oracle — durable state read-back, second channel (logs, callbacks, other tenant's view), or a controlled replica where instrumentation is allowed. Reproduction flaky: isolate the variable (timing, cache, state, version) with paired controls and research whether the mechanism is known to be stateful; report trial counts honestly. Impact disputed: research the program's own disclosed reports and severity examples and argue from the demonstrated effect, not adjectives. Reviewer cannot rerun the PoC: the submission is not self-contained — audit every path and reference, vendor the missing piece into `submission/`, and rerun from a clean copy. Proof blocked by scope: stop, label the consequence untested, and state the exact experiment that would resolve it under proper authorization. Proof blocked by capability (no browser, GUI or human observation): try automated alternatives first (headless browser, DOM/source analysis, callbacks, screenshots, console/network capture, alternate oracles); if none can observe the effect, label the finding untested/needs-human verification with the exact missing capability and human step — never refuted or "not vulnerable".
