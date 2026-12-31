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

## Negation audit: before any negative verdict

A negative is a claim like any other. Before recording `dead`, `not vulnerable`, or `no issue`, answer all six; if any answer is unknown, record `partial` or `blocked` instead:

1. **Sink reached?** Did the request actually reach the parser, query, template, fetcher, or authorization check? Prove it with a positive control, a known marker, or a response difference that only the sink produces.
2. **Oracle live?** Rule out a blind oracle: constant status/body hash (constant gate), challenge/login/error page, WAF block, redirect to auth, timing noise, or a response that never reflects the tested dimension.
3. **Baseline and control?** Did the clean baseline and the negative control differ from the probe in the expected dimension, with one variable changed?
4. **Class exhausted?** Were every applicable attack type, variation, encoding, and bypass-ladder rung tried for this surface and class — not one or two standard payloads?
5. **Envelope exact?** Is the negative scoped to `(host, path, method, principal, state, build, representation)` with the untested dimensions listed beside it?
6. **Evidence recorded?** Does the negative cite the exact request/response or artifact that proves the test ran and the result?

A negative without an envelope is not evidence; a negative from an unproven sink or blind oracle is a false negative waiting to be found by another researcher.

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

## Deterministic verification harnesses

Prefer code-decided differentials over reading a single response. These harnesses are small scripts over `curl` and recorded exchanges; they return a verdict with evidence, not a keyword match.

- **Echo normalization.** Before comparing two answers, replace every written form of the sent value (plain, HTML-escaped, URL-encoded, JSON-escaped, backslash-escaped) with the original value. A page that only echoes its input reads as unchanged.
- **Duplicate baseline.** Send the unchanged request twice when a comparison is needed; words that differ between those two answers change by themselves and are ignored. If the page changes too much by itself, report `inconclusive` instead of comparing.
- **SQLi differential.** Send the request unchanged, with an unbalanced quote, and with balanced values; for numbers also try arithmetic (`7-` vs `7-0`), and a double quote last. Verdicts: `confirmed` (unbalanced value shows a database error the normal page lacks and a balanced value does not, seen twice), `likely` (no error, but the target fails on the unbalanced value and answers an expression equal to the original like the original, seen twice), `filtered` (403/406/block page), `not_detected` (nothing broke or repaired; blind injection still possible), `inconclusive` (page changes by itself, answer lost, difference did not repeat, or error stayed constant). No value reads or changes data.
- **Timing differential.** Warm up, then alternate delay 0 with the delay three times, then with twice the delay twice; the control uses the same payload with delay 0. Compare each delayed answer with the median of the controls sent just before and after it, not the whole run. Compute noise from how far controls stray from their neighbors; twice the worst case is `detectable_delay_ms`. Verdicts: `confirmed` (every delayed answer was late and twice the delay added twice the time), `not_delayed` (two answers were not late), `noisy` (`detectable_delay_ms` is as large as the delay asks for), `filtered`, `inconclusive`.
- **Batch probe.** Send the unchanged request plus one request per candidate value; list values that answered like normal, and group distinct answers with status, new text, redirect, database error, reflection, and exchange id. Rows are leads, never findings.
- **Body-contract probe.** For JSON endpoints, send the unchanged request twice (a third time when it creates something and is then refused as a duplicate), then without each field, with each candidate name added, and with each field holding another JSON type. Compare answers as sets of `path=text`, masking sent names/values and ignoring numbers/ids/dates/paths that differ between two unchanged answers. Compare a candidate with a random name that got a value of the same type. Labels: `REQUIRED`, `NOT_REQUIRED`, `TYPE_VALIDATED`, `RECOGNIZED`, `IGNORED`, `REJECTED`, `FILTERED`, `UNCLEAR`.
- **Identity diff / AuthMatrix.** Compare two recorded exchanges with different sessions: require matching method, URL, non-credential headers, and body; report `credentials` as `same`/`different`/`not_observed` (never values), `body_equal` ignoring JSON whitespace/key order, and at most 20 changed top-level JSON field names. Replay recorded owner endpoints without credentials and as other accounts (up to 24 endpoints/64 requests, GET/HEAD/OPTIONS unless `allow_mutations`, stop on rate limit/bot check/two transport failures/four minutes); classify `access_gap`, `denied`, `public_identical`, `inconclusive`. Different credentials do not prove different users: establish ownership and expected permissions separately.
- **Limits.** These harnesses decide only the tested envelope; a `not_detected` or `inconclusive` result is not proof of safety. Record the exact requests, controls, and exchange ids; never treat a harness verdict as a finding without the impact proof.

## Adversarial gate and clean-room retest

Before a finding is marked `CONFIRMED-CRITICAL` or submission-ready, run two independent checks:

- **Adversarial gate.** A separate reviewer (or a fresh subagent/context) tries to disprove the finding on five axes: reachability from the stated attacker capability, prerequisite acquisition, reproducibility on the current build, scope, and claimed impact. Record the strongest counterevidence and the exact control or alternate path checked. An unresolved material gap prevents confirmation; a prior model verdict or historical example is not counterevidence.
- **Clean-room retest.** Reproduce from a clean copy of the finding folder alone: report, vendored PoC, and evidence, with no prior session, cookies, browser profile, or workspace state. Follow the report's steps verbatim from cold start, confirm each claim and screenshot, and fix or downgrade anything that fails. A finding that only reproduces with the original session is not submission-ready.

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

## Report format contract and provenance

When the engagement uses a fixed report format, follow it exactly; downstream triage parses it. Headings in order: `## Severity`, `## Summary`, `## Description`, `## Impact`, `## Affected`, `## Evidence`, `## Reproduction`, `## Component findings`, `## Chain value`, `## Provenance`.

- **Severity is one bare uppercase word on its own line** (`CRITICAL | HIGH | MEDIUM | LOW | INFO`). Triage greps it; `Medium (possibly High)` is unparseable.
- **Provenance is mandatory**, recorded at write time (phase, provider, model, effort, UTC date), never reconstructed later. First-report attribution is immutable: preserve the original provenance block verbatim; never replace origin with a later phase or editor. Do not put internal phase, provider, model, effort, or lead identifiers into the public report.
- **Bugcrowd VRT:** select one exact complete leaf. When the leaf has P1-P5 priority, that priority is authoritative for final severity (P1 = Critical, P2 = High, P3 = Medium, P4 = Low, P5 = Informational). Never write High for P3 or Medium for P2. When the best exact or closest-honest leaf has `priority: null`, keep that leaf and set severity from concrete proven impact; record whether the match is `exact` or `closest-honest` and state the impact-based rationale. Never choose a less honest scored leaf only to obtain priority.
- **HackerOne:** severity is evidence-based under HackerOne rules; calculate the requested CVSS version from the proven path, add the exact vector and score under `## CVSS`, make the score band match `## Severity` and the folder prefix, and write a standalone `## Impact` at report end (not inside Description).
- Rewrite the title to an impact-first platform pattern so vulnerability class, exact component, and strongest proven attacker outcome stand alone.
- No em dashes anywhere in reports or notes. Remove internal-only TLDR before submission; a marked Internal Reference CVSS block may be retained privately or removed for submission-facing source.

## Report compression and triage-replicability

Reviewers triage in minutes. Compress the public report for triage: target 500 to 1,000 words, fail every report above 1,500 words (manual researcher review is required before any report above that limit can proceed). Summary: three to five short sentences, normally 60 to 100 words, never above 130 — lead with attacker outcome, then broken boundary, affected scope, and material exploit conditions or limits. Business Impact / HackerOne Impact: target 50 to 100 words, hard maximum 130. Prerequisites: scan-friendly setup list, target 50 to 100 words, hard maximum 150. Remove duplicated proof, raw evidence-path inventories, exhaustive field lists, HTTP detail, negative-result matrices, remediation discussion, and test history from Impact and Prerequisites unless one concise fact is required to establish severity or reproduce the finding. Remove reproduction dates, exact byte counts, hashes, full identifiers, raw HTTP statuses, response timing, and test-history metadata from Summary and Impact; keep them in PoC output, reproduction results, screenshots, or private evidence. Give each fact one home: Summary is the decision overview; Proof of Concept / Fastest proof is the decisive action; Steps contain setup and executable actions; Impact contains consequences and limits; Recommended Fix contains remediation; Archive holds alternate paths, exhaustive controls, failed attempts, and test history. Rewrite holistically after any revision or escalation; never append one paragraph per attempt. Integrate each escalation delta into one most relevant public section. Reconcile Prerequisites against the exact state used by the successful proof — remove any claimed account, role, free seat, token, victim action, environment, or timing requirement the passing proof did not need; add any load-bearing condition it did need. Remove unsupported counts, personal-data classification, latent resolver impact, speculative chain, and intended public subset from the security claim.

Apply every triage-replicability check (full list in [submission gate](submission-gate.md)):
1. **Fastest proof exists and runs.** Reproduction opens with the single lowest-friction action that returns the decisive observation, executed verbatim, followed by a matching inline screenshot. A summary such as "run steps 2 through 5" plus screenshot is not a fastest-proof block. If no single action can prove the bug, include the shortest honest command sequence here.
2. **Prerequisites block exists** and covers accounts and how triage obtains them, tooling binaries and load-bearing flags, environment (VPN, IP allowlist, geo, residential egress, WAF), timing windows, side effects, and what the attacker does not need. Missing environment facts are the most expensive omission: they produce a "not reproducible" verdict on a working bug.
3. **Every step is an action.** Move scale arguments, enumerability analysis, data tables, remediation advice, negative-results discussion, and "no action needed" asides out of the numbered list into Business Impact or an unnumbered note.
4. **Every claim-bearing step carries a command.** If a step asserts a response and shows only a screenshot, either add the request or delete the claim.
5. **No step exceeds roughly 60 words of prose.** Longer means explanation crept into a direction; split it or move the prose out.
6. **Substitution is stated per value.** Every researcher-owned email, handle, org/tenant ID, object ID, and hosted PoC hostname carries an explicit swap instruction at or before first use.
7. **No step is pinned to perishable state** without a fallback (bundle hashes, "current newest" IDs, rolling content windows, promo campaigns, live third-party records must be harvested by an earlier step or carry an "if this returns empty, pick any value from step N" line).
8. **No blind write-back.** A step that writes to a real record must read current state first, or state exactly what the safe value is and why.
9. **Screenshot references render, and images match the shipped commands.** Only the markdown image form `![caption]` with target `screenshots/NN-name.png` (caption in the alt text); reject HTML comments, bold labels, and prose references. Every referenced path resolves and every retained PNG is referenced. Any image whose command was corrected must be re-captured, not reused.
10. **Attachment names match disk exactly.** A report naming `capture.har` while the file is `capture-final.har` sends triage looking for something that does not exist.
11. **No video anywhere.** Remove any `## Video PoC` section, watch-the-video callout, `poc.mp4` reference, and stated duration.
12. **User-Agent is current desktop Chrome** in every command.
13. **Attached script, when one exists, is presented as a co-equal path** in the Reproduction preamble, is safer than the prose it replaces, prompts for the triager's own credentials rather than embedding researcher credentials, and exposes host or limit overrides. For data-exposure proof, default execution shows full, unmasked values for no more than three representative records and an explicit opt-in mode masks them locally; report and script help give the exact masked-mode command. Execute default full mode verbatim once.
14. **Researcher-hosted PoC infrastructure becomes durable.** Every hosted dependency has a private runtime manifest, exact finding binding, attached server, redeploy instructions, and host override; PASS requires process supervision plus a fresh external semantic health check, not one successful page load. A report with no hosted dependency still records `{"required":false,"deployments":[]}`. For DNS rebinding, prefer a verified rebinding service with bounded retries and a deterministic server fallback accepting a triage-owned base unless another self-contained deterministic path exists; verify encoded IPs, exact hostname, expected signal, and cleanup. Do not pass a report dependent on manual researcher-operated DNS.
15. **Public prose uses plain triage language.** Name each account, record, data item, object, and state directly. Reject testing shorthand such as `fixture` or `fixtures`; replace it with concrete wording such as `test account you own`, `controlled test record`, or `seeded test data`. Replace internal phase labels in public variables and generated test resource names with semantic names (`p10OrgId`, `p09-revocation` are invalid public names even when snippets work). For every interactive or hidden input, state exact triage-owned source, expected value, invisible behavior when applicable, and Enter or submit action before input. Do not over-redact disposable program test evidence: researcher-owned target test account emails, usernames, OTPs, target-issued cookies, sessions, tokens, API keys, and target object identifiers may remain visible when they clarify reproduction or impact. Hide every password and every researcher-infrastructure secret. Do not mask impact-bearing values in bounded data-exposure proof: show up to three safe representative records exactly as returned, using three when available, and state that output is complete. Masked field shapes, stars, hashes, or counts alone do not prove the target disclosed a sensitive value. Use aggregate counts only for scale beyond three records.

## Screenshot and capture rules

- Capture genuinely with the approved tooling only. Never generate, paint, recreate, mock, or reconstruct an image. No screen recording or video of any kind.
- Cover at minimum the low-privilege starting state, the decisive result, and the control that shows the boundary exists.
- Reference every capture with the markdown image form `![caption]` and target `screenshots/NN-name.png` and nothing else. Caption states account or role, action, which snippet produced the output, and what triage should be looking at.
- Keep no more than six public screenshots by default. Seven to ten are allowed only for genuinely multi-stage proof and require a specific private `- Screenshot count exception: <reason>` in the gate record. More than ten cannot pass. Move superseded, alternate-path, and duplicative captures to `archive/`.
- Show up to three distinct safe representative records, using three when available, plus honest total scale. Never capture more records than proof needs.
- Data-exposure screenshots default to full, unmasked values for those bounded representative records. When disclosure of value establishes impact, exact third-party value is decisive; field names, stars, hashes, or counts alone are insufficient. State that values are shown exactly as returned. Minimize by limiting records and projecting only impact-bearing fields with real commands such as `jq`, never by masking those fields or painting/editing/reconstructing an image. Passwords and researcher-infrastructure secrets remain prohibited.
- Inspect full browser UI, not page content alone: reject unrelated tabs, windows, programs, targets, prior hunts, profile labels, inboxes, URLs, accounts, crash-restore prompts, password-manager UI, downloads, permissions, extensions, and notifications. Browser captures use exactly one target tab plus docked DevTools only when needed. Multiple visible tabs pass only when tab state is required proof and every tab belongs to the same finding.
- Every PNG retained in `screenshots/` is referenced; every reference resolves; every retained PNG decodes.
- If capture fails, retry only through the same required genuine surface (for a Console PoC: the console capture helper, another real DevTools input method, full docked DevTools instead of cropped, or native `console.warn`/`console.dir` when the target suppresses `console.log`; update the shipped snippet to match). Otherwise use NEEDS-EVIDENCE. Never fabricate an image, never PASS with substitute evidence, placeholder, or a missing decisive image.

## Account portability and runtime input provenance

A warmed browser profile is not a deliverable; the final report must remain portable to triage-owned state.

- Do not create platform-domain accounts until the report is independently proven and a PASS candidate exists with existing catch-all accounts or unauthenticated proof.
- For an authenticated PASS candidate, attempt to prepare every researcher-owned account used by the submitted proof with a distinct alias for the report's platform (Bugcrowd/HackerOne alias domains). Never use bare base addresses. Create equivalent platform-alias accounts only now, reproduce the claimed attacker path and controls with them, and capture the final submitted evidence from those accounts when the attempt succeeds.
- Platform aliases are preferred final-proof identities, not a hard PASS prerequisite. If the target blocks, delays, denies, or cannot provision the alias, fall back to the already proven catch-all account after a bounded attempt (one unique alias per required account plus at most one clean finding-owned browser-profile retry). Do not create repeated target records merely to obtain platform branding. Fallback requirements: the catch-all account is researcher-owned, equivalent in role/tier/state/affected path, freshly login-verified, and sufficient for every submitted claim and control; use genuine catch-all screenshots and evidence; record the alias domain, exact failure class, attempt count, timestamps, and catch-all equivalence; add a short neutral note to the report prerequisites or supporting material; mark accounts ready and email policy compliance `PASS (CATCHALL FALLBACK)`. The alias failure alone must not produce NEEDS-EVIDENCE. Use NEEDS-EVIDENCE only when neither the alias nor an equivalent catch-all account can provide repeatable final proof, or the catch-all differs in a load-bearing role/tier/state/behavior.
- Fully unauthenticated reports require no account and must not create one only for platform branding.
- Verify every account can be logged into from a fresh browser with recorded username and password, or document the exact OAuth/MFA path when password login is impossible. The report tells triage how to obtain each account itself (signup URL, tier, geo/verification requirement); if an account cannot be self-registered, say so plainly and say what the program must provide.
- Store full researcher test credentials in the private reproduction runbook (mode 0600), never in `report.md`, screenshots, public PoC attachments, or terminal history shown to triage. Researcher test emails, usernames, OTPs, target-issued tokens, IDs, cookies, and API keys may appear publicly when useful and disposable; researcher infrastructure secrets never may.
- After live proof and capture, restore every account and test object to the exact documented verification start state. Verify login, roles, relationships, object state, and reusable inputs once. Replace consumed one-time links, tokens, or accounts. Never make report reproduction depend on reacquiring a server browser profile, cookies, local storage, or terminal history.
- **Runtime input provenance:** for every pasted command, snippet, URL, email, ID, token, key, cookie, object reference, or state value, answer before its first use: where the gate obtained it during verification; where triage obtains its equivalent; whether the source is visibly shown or described because it must remain private; which account or role owns it. Safe browser-accessible values must be acquired in ordered runbook steps before use; never start with an unexplained copied value. Where a value flows between snippets, confirm the report chains it through storage or a printed `export` line rather than asking anyone to copy an identifier by hand.

## Submission package layout

Keep only submission material inside `submission/F-01-<slug>/`: ONE `report.md` (never `README.md` + `SUBMISSION.md` + `DESCRIPTION-*.md` copies), `screenshots/NN-descriptive-name.png`, report-linked sanitized files once in `attachments/` (never duplicated in root or `poc/`), and a private `archive/` (gate record, submit-ready JSON, reproduction runbook, report manual, escalation log). `archive/` is never submitted. Move other drafts, logs, and internal files beneath `archive/`. The private reproduction runbook (mode 0600) carries: status, verification environment, preconditions (accounts, roles, access tiers, tooling, environment, timing windows, mailbox/MFA/device needs, account email policy, victim interaction, attacker does not need, side effects and revert, server profile dependency), account inventory (login URL, how triage obtains an equivalent, username/email, email policy compliance, password or NOT REQUIRED, role and tier, MFA/OTP source, starting state), runtime input provenance table, capture steps (copy from, paste/run, expected visible result, screenshot needed), expected impact, final package checklist, and reset/cleanup. Every runbook step matches the final report; the report tells triage how to use its own accounts, the runbook substitutes exact researcher credentials and values.

The folder holds only what is actually submitted — `report.md`, its referenced `screenshots/`, and report-linked `attachments/` — and nothing else: no drafts, planning notes, `.bak` files, or scratch. Screenshots may be genuine captures from any real tool (browser, Burp, Caido, iTerm2 or another terminal) showing real command output, cropped to the proof. No submitted file mentions AI or automation. Platform answer-field text (HackerOne/Bugcrowd form fields) and disclosure email bodies are not submission files — deliver them to the operator in chat inside a fenced code block, and keep only the uploaded report and its attachments in the folder.

## Severity and classification

Explain likelihood/preconditions and business/technical impact separately. Distinguish exposure, weakness, exploitability and risk. Use the engagement's requested scoring standard; if none is specified and a score is useful, use the current applicable CVSS guidance and a verified calculator rather than guessing a number.

When publishing CVSS, provide version, nomenclature/metric groups, score, vector and rationale for non-obvious metrics. CVSS is owned by FIRST and used by permission. A Base score communicates intrinsic severity, not the organization's complete risk; incorporate environment and threat context separately. Do not transfer a vendor score unchanged when the demonstrated conditions differ. In bounty contexts, argue severity from the program's own impact examples first; CVSS second.

Use specific CWE and framework identifiers only after checking their definitions and fit. ATT&CK/ATLAS describes behavior; OWASP lists/control standards guide relevant tests; neither proves exploitability. Novel behavior may need a narrative instead of a forced identifier.

Group manifestations by root cause and remediation while preserving materially different impacts. Don't inflate severity or finding count because several tools reported the same issue. Hardening opportunities and architectural trust assumptions should not be disguised as confirmed exploit findings.

## Report contract

At engagement level provide objective/scope, assessment period/vantages, tested identities and material surfaces, sampling rationale, findings, control observations, limitations, unresolved leads and next actions. End with all issues ranked by severity + real impact (+ published-table pay on bug bounty only, plus duplicate/triviality risk on bounty; include CVSS when applicable): on bug bounty submit first the highest proven-impact, least-automatable, non-duplicate findings and rank trivial, easily-discoverable issues lower even when valid; on a pentest rank every bug by severity + impact without trivialness gating. A truthful negative assessment says "no issue demonstrated within these tests," not "no vulnerabilities exist."

## Cleanup and retest

Reconcile all test-created accounts/files/objects, listeners/processes, credentials/certificates, ACL/config changes, test AP/device state and external infrastructure. Remove/revoke only engagement-owned state according to the agreed procedure; preserve audit trails and evidence. Record what was actually cleaned and what an owner must still do.

Retest the original case on the remediated build with comparable identity, state and vantage. Test a legitimate baseline plus relevant sibling/alternate path. Distinguish **fixed**, **partially fixed**, **still reproducible**, **not reproducible under current conditions**, and **blocked/untested**. Failure to reproduce without the original prerequisites does not prove a patch.

## Final reconciliation

Compare scope and objectives against the ledger: assets, services, identities, tenants, features, states, trust boundaries, versions, observed anomalies and chain edges. Every material unresolved item needs a disposition and reason. Make any user-imposed limit exhaustion, absent credentials/hardware, unavailable services and forbidden impact visible.

Declare completion only for the stated assessment boundary and evidence. If stopped early, use an honest status such as `partial` or `blocked` (use `paused_budget` only when the user explicitly set a limit or requested a pause), name remaining work and preserve a concrete resumption point. Never hide unfinished testing behind a polished report.

## When blocked on proof: research the next step

A finding you cannot prove is a lead, and leads have a research path. Effect invisible: find a better oracle — durable state read-back, second channel (logs, callbacks, other tenant's view), or a controlled replica where instrumentation is allowed. Reproduction flaky: isolate the variable (timing, cache, state, version) with paired controls and research whether the mechanism is known to be stateful; report trial counts honestly. Impact disputed: research the program's own disclosed reports and severity examples and argue from the demonstrated effect, not adjectives. Reviewer cannot rerun the PoC: the submission is not self-contained — audit every path and reference, vendor the missing piece into `submission/`, and rerun from a clean copy. Proof blocked by scope: stop, label the consequence untested, and state the exact experiment that would resolve it under proper authorization. Proof blocked by capability (no browser, GUI or human observation): try automated alternatives first (headless browser, DOM/source analysis, callbacks, screenshots, console/network capture, alternate oracles); if none can observe the effect, label the finding untested/needs-human verification with the exact missing capability and human step — never refuted or "not vulnerable".
