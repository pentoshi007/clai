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

See [recon and surface expansion](recon-surface.md#functional-sibling-hosts-and-surface-shape) for the full scope rule covering directly linked first-party siblings (`app.X`, `id.X`, `auth.X`, `account.X`, `login.X`, `api.X`) versus third-party providers and explicit exclusions.

## What the program expects and pays for (read before testing)

Scope tells you where you may test; the program description, severity taxonomy, reward table, VRT/impact examples, known issues, invalid-class list, relevancy guidelines and submission guidelines tell you what the company actually wants, will pay for and how to submit without rejection. Read them before the first probe and record them verbatim in `scope.md`:

- **Accepted classes and impact examples:** the vulnerability types and demonstrated impacts the program lists as eligible (e.g., account takeover, SQLi, SSRF to metadata, stored XSS to admin) and the severity/payout mapping.
- **Explicitly rejected or low-value classes:** known issues, out-of-scope vulnerability types, self-XSS, open redirect alone, hygiene and best-practice gaps — record them so you do not burn budget or submit something that will be marked not applicable.
- **Program-specific wording:** how the program describes accepted impact and severity, so reports map to its own language and taxonomy.
- **Relevancy guidelines:** what the program considers relevant and rewardable — required impact, affected data or users, out-of-scope vulnerability types, duplicate policy and any "not applicable" criteria — so candidates are judged against the program's own bar before investing in them.
- **Submission guidelines:** the program's required submission channel, report format and fields, required proof (PoC, reproduction steps, impact statement, screenshots or video) and the reasons reports get rejected (missing impact, out-of-scope asset, known issue, duplicate, hygiene-only, non-reproducible) — record them so the report passes triage on the first try.

In scope is not the same as payable: even medium/high issues without genuine company risk or matching program expectations drop to low/info/N/A (never submit intended behavior or trivial test data). Prioritize accepted classes first while still recording every severity, and when a finding misses an accepted class, note what stronger impact would make it payable. Keep this list in mind during recon, testing, triage and report writing.

## Session discipline

- **Define → select → execute:** name today's feature and impact goal, pick one or two bug classes, and hunt only those. Wandering burns validity and budget.
- **One target per working context.** Findings, payloads, and stack assumptions bleed across targets in a long session; checkpoint per target in the ledger ([operations](operations.md)) and reload it on return instead of trusting memory.
- **Rotation clock:** if ~20 minutes pass without progress on one endpoint/class, rotate (different endpoint, class, or axis of expansion). Stop signals: uniform 403s, 20+ identical responses, five stacked preconditions, 30+ minutes stuck. Rotation is not surrender — park the lead with its reopening condition.
- **Pre-hunt intelligence pays most:** disclosed reports for this program/stack (what pays, what severity language works, what is picked over), fix diffs for disclosed bugs (hunt the same anti-pattern elsewhere), and developer psychology (new features, integrations, migrations, and admin/support tooling are where the mental model is thinnest). Run [duplicate checking](duplicate-checking.md) against these sources before confirming or submitting.
- **Big programs get a phase plan.** On a flagship scope (Meta, Microsoft, comparably huge estates) recon yields a long surface list; after recon saturates and before the first test, write `plan.md` in the target folder root — phases grouped by category, ordered by severity potential, covering every recorded surface — then work it phase by phase and update it as phases land. The plan is how a big program stays systematic, efficient, and misses nothing.

## Research search control and spin-off leads

Run the hunt as a changing portfolio of mechanism families with an approaches ledger and an independent adversarial check before `CONFIRMED-CRITICAL` — full protocol in [bug bounty pipeline](bug-bounty-pipeline.md#goal-cycles--browser-walk-and-critical-hunt). Triage every returned spin-off lead ([Phase 7](bug-bounty-pipeline.md#phase-7--validate-and-escalate)): filter OOS/dup, pressure-test "so what?", file resource-gated leads with required resource, and bound recursion (a lead from a spin-off worker is filed only, never auto-dispatched). **SSRF kill rule:** if escalation disproves internal reach with no internal-response read, status/timing/size oracle, protocol smuggling, file read, or concrete privileged server-side request, it is NA, external-only — flip it to disproved and stop.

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

Prioritize critical/high/accepted-class surfaces first while giving every tier equal full effort when its turn comes — read all applicable guides first, sweep every attack type/variation, run the bypass ladder on WAF/403 blocks ([edge and WAF](edge-waf.md)), and escalate/chain confirmed bugs before moving on ([class-complete sweep](sweep-methodology.md), [operations](operations.md)).

## Intel loop (between sessions)

Refresh per target: new CVEs/advisories for the fingerprinted stack (version-confirmed, not headline-matched), fresh technique research for that stack, newly disclosed reports on the program, new features/assets added to scope, and your own untested-surface list. New assets and post-patch regressions are the highest-yield re-entry points; after a fix ships, diff the surface (status flips, new routes, stack drift) and retest siblings of the fixed bug first ([triage](triage.md) regression method).

## Validation and submission economics

Run every candidate through [triage](triage.md) and the false-positive challenge in [evidence and closure](evidence-reporting.md) before drafting. Bounty-specific killers: theoretical impact without a demonstrated step, intended/documented company behavior framed as a bug, trivial/test/public data of no value to the company, hygiene dressed as vulnerability, duplicate root causes (run [duplicate checking](duplicate-checking.md) by root cause, not title), and out-of-scope assets. Also re-check the program's accepted classes and impact examples: a valid in-scope bug that does not match them can still be marked not applicable, so record it as an observation or chain fuel and note what stronger impact would make it payable. Every candidate carries its scope-and-acceptance record from the surface entry into `submission/`: exact in-scope asset/surface, verbatim allow rule, accepted vulnerability class and demonstrated impact, duplicate-check result with sources, and the exclusions, known issues and duplicates checked, so a valid in-scope issue is not marked "Not Applicable" on submission. Severity is argued from demonstrated effect in the program's own taxonomy (Bugcrowd VRT where applicable — closest supported category, adjustment justified by impact, never invented categories; see [release review](disclosure.md)). End bounty work with all issues ranked by severity + published-table pay + real impact + duplicate/triviality risk (with CVSS): submit first what has the highest proven real impact and the lowest chance of being an easily-automated hackbot duplicate or informational, and rank trivial, easily-discoverable issues lower even when valid (still reported, just later). Reports are written plainly and self-contained in `submission/`: every script, report and evidence file references only relative paths inside that folder, because the reviewer has no access to the workspace, `evidence/` or local paths. Never auto-submit without the operator's explicit approval where the workflow requires it.

## Submission gate

Before treating any finding as submission-ready, run the triage gate in [submission gate](submission-gate.md) (`PASS` / `REJECTED` / `NEEDS-EVIDENCE`): enforce every submission floor (Medium, pure DoS, High/Critical SSRF, session-swap, low-sensitivity exposure, credential liveness/authority, self-only state), business-intent research, production-realistic delivery, fresh reproduction, replicability, report compression, genuine screenshots, account portability, and runtime input provenance. A primitive without a demonstrated attacker outcome is a lead, not a finding. Never submit, upload, or contact the program; never fabricate evidence.

## Persistence across sessions

Keep the per-target ledger current: tested matrix, negatives with envelopes, parked leads with reopening conditions, and confirmed findings. Cross-target memory (which classes pay on which stacks) is generic craft knowledge — record it without target-identifying data unless the operator opts into persistent per-target recall. On return, reload the ledger and `plan.md` (big targets) and resume at the frontier instead of re-running recon.

## When blocked

A dead class on this target is data: record the envelope tested, rotate class or target, and let intel (new assets, patches, disclosures) reopen it later. Never manufacture findings to justify time spent — a clean, well-evidenced negative session preserves validity ratio and program trust.

A blocker that needs a human or an unavailable resource — a code, link, login, 2FA click, approval, new account or service — is recorded as `blocked` with the exact prerequisite and human action needed, then parked. Continue immediately with the next unblocked in-scope surface or target. Only after all unblocked work is dispositioned do you stop and report the blocker queue with exactly what you need from the operator. A clean result is a failed hunt until every in-scope surface and applicable technique is dispositioned; never stop early because the easy classes came back empty, and never invent a finding to avoid that outcome.

**Field kit.** Program scope/hacktivity archives, fix-diff reading, surface-diff snapshots between sessions, and the shared proxy/callback toolkit from the domain guides. The kit serves target selection and chaining; proof standards never relax for bounty work.
