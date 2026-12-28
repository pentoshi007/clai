# Bug bounty operations: programs, chaining, and payout discipline

Use when the engagement is a bug bounty program (public or private) rather than a contracted pentest or red team. The hunting method is shared with [operations](operations.md) and the domain guides; this file covers what programs reward, how to choose targets, and how findings become accepted reports. Program rules are scope law — read them verbatim into `scope.md` before testing.

## Mode confirmation (before anything else)

The same target yields different valid findings per engagement type. Confirm which mode applies and write it as the first line of your notes:

| Mode | What counts | What gets rejected |
| --- | --- | --- |
| Bug bounty | Impact-demonstrated bugs, chained to attacker-attainable harm | Hygiene alone (EOL software, permissive headers, stack traces, best-practice gaps) |
| Pentest (signed SoW) | Per SoW — usually hygiene + impact + recon | Out-of-scope assets, unsigned testing |
| Red team | Hygiene + recon + defensive observations are deliverables | Nothing — even "no finding" can be a positive observation |
| Internal audit | Compliance-mapped findings | Findings without a control mapping |

If the language is mixed, default to bounty discipline (strictest validation) until clarified. Hygiene observations on a bounty target are context and chain fuel, never standalone submissions.

## Pipeline and phase handoffs

A structured bug bounty engagement runs as phases with explicit handoffs: Recon (lightweight unauthenticated surface map) → Access (accounts, authenticated walk, access mode) → Sweep (breadth-first class coverage) → Close-out (audit coverage, validate reports, hand off, release profiles) → goal cycles (Browser walk, Critical hunt) → Triage (So-What gate, DIG/CANDIDATE/NA/MERGED) → Validate-escalate → Verify-escalate → optional independent pre-gate escalation → Triage gate (PASS/REJECTED/NEEDS-EVIDENCE) → Duplicate check. Skip phases that do not fit the run and record skipped phases as skipped, not tested. Full phase map, routing, triage gate, spin-off leads, pre-gate escalation and report contract: [bug bounty pipeline](bug-bounty-pipeline.md). Account setup, access modes, resource graph and MFA persistence: [access provisioning](access-provisioning.md). Coverage accounting, eligibility, test events and chain stage: [coverage accounting](coverage-accounting.md). Submit-or-not standard: [submission gate](submission-gate.md).

## Functional sibling hosts

Many programs list `www.X` while signup, login, account management, or the application API lives on `app.X`, `id.X`, `auth.X`, `account.X`, `login.X`, or `api.X`. A first-party sibling directly used by the listed application is part of the same target surface — following that flow is normal user behavior. Record each sibling with role and flow evidence (exact listed-target URL and redirect/link/form evidence) and include its hostname in the canonical scope host list. Passive DNS discovery or a suggestive hostname is not enough; third-party identity providers, captcha, analytics, CDN, support SaaS, and payment processors remain external. A program rule explicitly excluding the sibling wins; generic scope wording that names `www.X` does not exclude a directly linked first-party `account.X`, `auth.X`, or `api.X`.

## What the program expects and pays for (read before testing)

Scope tells you where you may test; the program description, severity taxonomy, reward table, VRT/impact examples, known issues and invalid-class list tell you what the company actually wants and will pay for. Read them before the first probe and record them verbatim in `scope.md` or the ledger:

- **Accepted classes and impact examples:** the vulnerability types and demonstrated impacts the program lists as eligible (e.g., account takeover, SQLi, SSRF to metadata, stored XSS to admin) and the severity/payout mapping.
- **Explicitly rejected or low-value classes:** known issues, out-of-scope vulnerability types, self-XSS, open redirect alone, hygiene and best-practice gaps — record them so you do not burn budget or submit something that will be marked not applicable.
- **Program-specific wording:** how the program describes accepted impact and severity, so reports map to its own language and taxonomy.

In scope is not the same as payable: a valid in-scope bug can still be marked informational, low, or not applicable if it does not match an accepted class or the exact impact bar the program demands — even when its technical severity looks medium or high. A finding without genuine, demonstrable risk to the company (for example, intended/documented company behavior or trivial test/dummy/public data of no value to the company) has little or no payout value. Think out of the box across all in-scope techniques and chains to prove real company risk with zero false positives. Prioritize Critical/High and high-impact Medium issues first because they carry much lower duplicate and informational risk, and rank lower/no-impact observations lower — while still hunting and recording all valid severities (Low, Medium, High, Critical, Excellent). When a finding does not clearly match an accepted class, record it as an observation or chain fuel and note what stronger impact would make it payable. Keep this list in mind during recon, testing, triage and report writing.

## Session discipline

- **Define → select → execute:** name today's feature and impact goal, pick one or two bug classes, and hunt only those. Wandering burns validity and budget.
- **One target per working context.** Findings, payloads, and stack assumptions bleed across targets in a long session; checkpoint per target in the ledger ([operations](operations.md)) and reload it on return instead of trusting memory.
- **Rotation clock:** if ~20 minutes pass without progress on one endpoint/class, rotate (different endpoint, class, or axis of expansion). Stop signals: uniform 403s, 20+ identical responses, five stacked preconditions, 30+ minutes stuck. Rotation is not surrender — park the lead with its reopening condition.
- **Pre-hunt intelligence pays most:** disclosed reports for this program/stack (what pays, what severity language works, what is picked over), fix diffs for disclosed bugs (hunt the same anti-pattern elsewhere), and developer psychology (new features, integrations, migrations, and admin/support tooling are where the mental model is thinnest). Run [duplicate checking](duplicate-checking.md) against these sources before confirming or submitting.
- **Big programs get a phase plan.** On a flagship scope (Meta, Microsoft, comparably huge estates) recon yields a long surface list; after recon saturates and before the first test, write `plan.md` in the target folder root — phases grouped by category, ordered by severity potential, covering every recorded surface — then work it phase by phase and update it as phases land. The plan is how a big program stays systematic, efficient, and misses nothing.

## Research search control and spin-off leads

Manage a hunt as a changing portfolio of mechanism families, not a fixed assignment of agents to vulnerability classes. Begin with several genuinely different approaches based on the observed architecture; keep multiple incompatible routes alive across rounds. Maintain an approaches ledger (`{family, mechanism, surface, status: unexplored|active|blocked|partial|confirmed, evidence, blocker, next_test}`). If workers converge on one family, redirect the next available worker to an underexplored family. When an approach stalls, mark it blocked; reopen only when a materially new mechanism, input path, consumer, or chain construction exists. A concurrency limit is not a total-round limit: as workers finish, synthesize and launch new rounds. Do not stop because the first wave fails, browser coverage completes, or no immediate lead looks critical. For every concrete primitive, identify attacker-controlled values, their lifetime, affected objects, trust boundaries, and downstream consumers; search for chains through caches, persistent state, identity changes, async jobs, parsers, callbacks, dynamic dispatch, and privileged operations. Before marking a finding confirmed-critical, use an independent adversarial check to try to disprove reachability, prerequisites, reproducibility, scope, and claimed impact.

**Spin-off leads:** triage every lead a worker hands back; never drop it. Filter out-of-scope or duplicate leads (say which). Pressure-test severity with a "so what?" before promoting. **SSRF kill rule:** when an SSRF lead's escalation disproves internal reach and there is no internal-response read, status/timing/size oracle, protocol smuggling, file read, or concrete privileged server-side request, it is NA, external-only — flip it to disproved and stop; do not keep it as Medium or spend more cycles characterizing the primitive. Resource-gated leads (plausibly Medium+ but needing a resource you do not have) go to a spin-off leads file with the exact required resource. Low-value leads are filed only. Recursion bound: a lead surfaced by a worker that was itself spawned from a spin-off lead is always just filed, never auto-dispatched.

## Target selection: go / no-go

Score before investing hours: scope breadth and asset freshness, program responsiveness and payout history, stack familiarity, and competition (fresh programs and newly added assets beat picked-over flagships). For smart-contract programs, pre-dive kill signals (tiny TVL, multiple top-tier audits of the current version, minimal surface) live in [crypto and contracts](crypto-contracts.md). A quick surface pass that shows only static marketing surface with no auth, API, or user data is a no-go — move on and record why.

## Cluster hunting (A → B → C)

One bug is rarely alone. When bug A confirms, hunt its neighborhood before writing anything: same feature other roles, same pattern other endpoints, same root cause other versions/channels. Known chain shapes to check immediately:

| Found A | Check B | Check C |
| --- | --- | --- |
| IDOR read on one verb | Write/delete verbs on the same path | Sibling endpoints, bulk/export paths |
| IDOR on current version | Same flaw on old/mobile version | Leaked IDs fueling the next IDOR |
| Auth bypass on one entrance | Every sibling in the same controller | Legacy/old-version entrances |
| Stored XSS | Higher-role viewers (admin/support) | Email/export/PDF rendering of the same data |
| SSRF with callback | Internal services reachable | Redirect-chained SSRF, metadata path |
| Open redirect | OAuth code theft via redirect chaining | Host-header/reset poisoning |
| Source/spec leak | Undocumented operations in the spec | Secrets and old versions in the same leak |
| Subdomain takeover | OAuth redirect allowlists naming it | Parent-domain cookie scope, CSP trust |

Chains must be proven edge by edge with compatible preconditions ([evidence and closure](evidence-reporting.md)). A conditionally-valid primitive (open redirect, blind SSRF, self-XSS) is chain fuel — hunt the chain before submitting it alone at low severity.

## High-value targets: try very hard

High-value classes — whatever is generally considered critical/high or high-impact for the target's domain and program, with SQLi, XSS, SSTI, RCE, SQLi-to-RCE, auth/object-control bypass, SSRF, deserialization and file read/write as common examples rather than a fixed list — get maximum priority (test them first); every class gets maximum effort when its turn comes. Read every applicable reference before the first probe, enumerate every attack type and variation from your knowledge and current research (including practitioner threads on X/Twitter and blogs), and try multiple variations of each — not one or two standard commands. A WAF block, 403/4xx or filter starts the bypass ladder ([edge and WAF](edge-waf.md)), not a verdict. When a finding confirms, document it, then push for deeper impact, related privileges, sibling surfaces and escalation chains before moving on; then continue to the next untested surface with the same intensity. Order strictly by severity potential: critical/high first, then medium, then low — priority is descending by severity, effort is equal for every class; obvious low-severity issues can be documented and queued, while low-severity leads that need heavy testing go in the surface ledger and are tested after the high-priority work. Low is never skipped — only ordered.

## Intel loop (between sessions)

Refresh per target: new CVEs/advisories for the fingerprinted stack (version-confirmed, not headline-matched), fresh technique research for that stack, newly disclosed reports on the program, new features/assets added to scope, and your own untested-surface list. New assets and post-patch regressions are the highest-yield re-entry points; after a fix ships, diff the surface (status flips, new routes, stack drift) and retest siblings of the fixed bug first ([triage](triage.md) regression method).

## Validation and submission economics

Run every candidate through [triage](triage.md) and the false-positive challenge in [evidence and closure](evidence-reporting.md) before drafting. Bounty-specific killers: theoretical impact without a demonstrated step, intended/documented company behavior framed as a bug, trivial/test/public data of no value to the company, hygiene dressed as vulnerability, duplicate root causes (run [duplicate checking](duplicate-checking.md) by root cause, not title), and out-of-scope assets. Also re-check the program's accepted classes and impact examples: a valid in-scope bug that does not match them can still be marked not applicable, so record it as an observation or chain fuel and note what stronger impact would make it payable. Every candidate carries its scope-and-acceptance record from the surface entry into `submission/`: exact in-scope asset/surface, verbatim allow rule, accepted vulnerability class and demonstrated impact, duplicate-check result with sources, and the exclusions, known issues and duplicates checked, so a valid in-scope issue is not marked "Not Applicable" on submission. Severity is argued from demonstrated effect in the program's own taxonomy (Bugcrowd VRT where applicable — closest supported category, adjustment justified by impact, never invented categories; see [release review](disclosure.md)). At the end of work, list every discovered issue with Severity, estimated payout/eligibility (from published program tables only; `unverified` or `N/A` if unpublished — never invent payout numbers), CVSS (version, score, and vector when applicable), and real-world impact, ordered by combined `severity + payout potential + real impact`. Reports are written plainly and self-contained in `submission/`: every script, report and evidence file references only relative paths inside that folder, because the reviewer has no access to the workspace, `evidence/` or local paths. Never auto-submit without the operator's explicit approval where the workflow requires it.

## Submission gate

Before a finding is treated as submission-ready, run the brutally honest triage gate in [submission gate](submission-gate.md): verdicts PASS/REJECTED/NEEDS-EVIDENCE; submission floors (global Medium floor; pure DoS excluded regardless of severity; SSRF only at High/Critical; session-swap needs a proven Medium+ induced consequence; low-sensitivity read-only exposure needs material sensitivity; credential liveness plus authority; self-only state needs a downstream trust consumer); mandatory business-intent research; production-realistic attacker delivery (harness-only actions do not prove delivery); fresh live reproduction; triage-replicability checks; report compression; genuine screenshot set; account portability and runtime input provenance. A primitive without a demonstrated attacker outcome is a lead, not a finding. Never submit, upload, or contact the program; never fabricate evidence.

## Persistence across sessions

Keep the per-target ledger current: tested matrix, negatives with envelopes, parked leads with reopening conditions, and confirmed findings. Cross-target memory (which classes pay on which stacks) is generic craft knowledge — record it without target-identifying data unless the operator opts into persistent per-target recall. On return, reload the ledger and `plan.md` (big targets) and resume at the frontier instead of re-running recon.

## When blocked

A dead class on this target is data: record the envelope tested, rotate class or target, and let intel (new assets, patches, disclosures) reopen it later. Never manufacture findings to justify time spent — a clean, well-evidenced negative session preserves validity ratio and program trust.

A blocker that needs a human or an unavailable resource — a code, link, login, 2FA click, approval, new account or service — is recorded as `blocked` with the exact prerequisite and human action needed, then parked. Continue immediately with the next unblocked in-scope surface or target. Only after all unblocked work is dispositioned do you stop and report the blocker queue with exactly what you need from the operator. A clean result is a failed hunt until every in-scope surface and applicable technique is dispositioned; never stop early because the easy classes came back empty, and never invent a finding to avoid that outcome.

**Field kit.** Program scope/hacktivity archives, fix-diff reading, surface-diff snapshots between sessions, and the shared proxy/callback toolkit from the domain guides. The kit serves target selection and chaining; proof standards never relax for bounty work.
