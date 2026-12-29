# Coverage accounting: proving the sweep is complete

Use when running a breadth sweep or closing out an engagement. Coverage is a ledger, not a feeling: a dead verdict with controlled evidence is worth as much as a confirmed one, because it stops later work from re-testing it. Breadth first, depth later; the chain stage runs before close-out.

## Canonical test vocabulary

Every endpoint-scoped class maps to exactly one canonical test name. Do not substitute aliases (`graphql` for `graphql-authz`, `cache-deception` for `cache`). The endpoint-scoped set (38 classes):

- Server-side execution: `ssrf`, `ssti`, `xxe`, `deser`, `jndi`, `lfi`, `redirect`, `upload`
- Access control: `idor`, `idor-x`, `unauth-access`, `id-walk`, `path-bypass`, `method-override`, `api-version`, `func-level`, `graphql-authz`
- Authentication and session: `jwt`, `session`, `oauth`, `pwreset`, `token-leak`, `siwe`, `preauth-bypass`
- Business logic: `numeric`, `massassign`, `race`, `idempotency`, `workflow`, `method-swap`, `entitlement`
- Client-side and protocol: `domxss`, `cswsh`, `cache`, `header-inj`, `second-order`, `api-abuse`
- Injection (demoted subset): `injection`

## Endpoint-scoped versus target-scoped

Endpoint-scoped verdicts attach to eligible shapes. Nine rows are target-scoped sweeps and never belong to one shape; each requires its own angle file and machine-readable record:

`public-admin-debug`, `exposed-code-config`, `information-disclosure`, `dns-takeover`, `cloud-storage`, `open-backends`, `bundle-secrets`, `auth-aware-infra`, `websockets`.

Target-scoped status is `confirmed`, `dead`, `partial`, `not-applicable`, or `policy-excluded`; `reason` and `angle` are mandatory. `not-applicable` means no relevant target sink or state; missing mode, identity, object, or prerequisite is `partial`; `policy-excluded` requires the exact program exclusion source. Do not combine several target rows into one angle file — one-to-one records make missing infrastructure coverage visible.

## Coverage frontier: open cells gate completion

Coverage accounting proves what was tested; the frontier proves what is still open. Maintain `frontier.jsonl` (or the ledger's frontier table) with one cell per `(surface, class, vector, identity/state)`:

`{"surface":"POST https://host/api/orders/{id}","class":"idor-x","vector":"GET|PUT|DELETE","identity":"A->B","status":"open|covered|partial|blocked|waived","evidence":"raw/...","reason":"..."}`

- A cell is `covered` only when cited recorded proof (evidence path or exchange id) shows the test and its result; an assertion, a scanner run, or a clean response without a control does not close it.
- `partial` and `blocked` remain visible and gate completion; `waived` requires an explicit operator waiver or a cited program-policy exclusion.
- Each planner pass surfaces the top open blind spots (highest severity potential first) and dispatches intents against them. Completion requires zero open cells or an explicit waiver; late cells discovered after an epoch gate the next epoch, or are reported as untested at finish.
- A frontier cell is not a finding: it is a test obligation. Findings and negatives both close cells only with their evidence envelope.

## Eligibility: what each class is allowed to test

Build a per-class eligibility file from the union of: endpoint catalog and browser-observed traffic; authenticated and unauthenticated traffic capture; API documents and GraphQL operations; JS and source-map operation candidates; SPA route-manifest candidates. Then filter to canonical scope hosts and the class's required sink or state.

- `pending --test <class>` is only one source. A candidate does not disappear because a browser walk failed to trigger it. SSRF needs an attacker-controlled URL-like input; upload needs a file input or processing route; IDOR needs an object reference; numeric tampering needs numeric state; session/OAuth need auth-flow routes; DOM XSS needs browser-rendered input. Static assets, health checks, unrelated GET routes, and third-party provider traffic are not eligible for every class.
- Write an eligibility file and a reason file for every class. For non-empty eligibility, state the exact sink/state rule used to include shapes. For empty eligibility, state why the class is mode-inapplicable or why the target has no matching sink/state. Missing eligibility or reason means the class was never routed, not that it had zero work.
- Every operation candidate whose `classes` array contains `<class>` must appear in that class's eligibility file. Do not filter it out because the request was static-only, the browser never fired it, the current identity lacks object state, or the prerequisite is blocked — those produce a `partial` event for the exact shape.
- Only a schema-valid orphan exclusion can exempt a candidate: `duplicate` (covered_by_shape already eligible/tested), `policy-excluded` (exact policy source), `third-party` (host absent from canonical scope hosts), or `parser-artifact` (exact extraction defect with file-backed evidence). Static-only discovery, no live request, missing context/identity/object/state, or a blocked prerequisite never qualify. Route the exact candidate to its declared classes and retain it as PARTIAL.

## Test events and the evidence contract

Every exact shape tested gets its own `test` event. Bind the verdict to evidence for that shape: compute the shape binding before append and copy it exactly into `evidence_shape`; do not hand-normalize IDs or query strings.

- `test` uses the exact canonical name; `result` is exactly `confirmed | dead | partial | skipped`.
- `confirmed` and `dead` require an existing target-relative `evidence` and an exact `evidence_shape` equal to the eligible shape.
- `confirmed` also requires `attack_evidence`. Require `baseline_evidence` for differential, auth, access-control, workflow, and business-logic claims. Require `verification_evidence` when the claim changes state or depends on owner-side observation. Use `not-applicable: <reason>` only when that evidence role genuinely does not apply.
- One report may cover several endpoints only when every endpoint has its own event and individual reproduction evidence. Never copy one confirmed verdict across related or unrelated shapes.
- `partial` requires the exact gap and existing evidence for work completed so far. Missing account, object, workflow state, browser access, or owner verification is PARTIAL, not DEAD.
- `skipped` is reserved for explicit policy exclusion and requires the exclusion source; it does not count as full completion.
- `N/A` exists only at class eligibility level when no relevant sink or state exists. `PENDING` means an eligible shape has no controlled terminal verdict. `DEAD` means controlled evidence disproved the exact hypothesis.

**Browser-backed retry for challenged API shapes.** A direct `curl` response of 403, 406, client challenge, captcha HTML, login HTML, or unexpected HTML is not proof the endpoint is dead. After the network retry policy, replay once through authenticated CDP or in-page `fetch` using the correct live profile and normal application headers. Save both the direct response and the browser-backed response. If browser replay cannot be made, mark the exact shape PARTIAL with the challenge evidence. Never turn a challenge page into DEAD.

## Stage A: controller lanes (serial across browser state)

You are the only actor allowed to navigate authenticated profiles. In a dual lane, use both profiles deliberately and serially: two profiles enable attacker/victim correlation; they do not authorize two agents to mutate the accounts concurrently.

- **Dual lane:** A is clean control and attacker; B is victim, verification, and later disruptive-test identity. Finish every cross-account test before any action that could revoke B.
- **Single lane:** use whichever auth is valid. Run authenticated-versus-unauthenticated checks and reversible own-account tests. Cross-account classes are inapplicable, not silently degraded.
- **Unauth lane:** acquire one clean profile and keep it leased for close-out. Run DOM XSS, postMessage, open redirect confirmation, cache deception, and all applicable stateless work. Do not retry registration or wait for access.

**Bounded browser discovery pre-pass:** spend no more than 15 minutes and visit no more than 10 routes. Prioritize main navigation/dashboard; account, tenant, team, member, invitation, and role management; settings, security, MFA, SSO, OAuth, session controls; billing, plan, entitlement, order, booking, workflow transitions; upload, import, attachment, image, document, integration, webhook, export, and public-sharing entry points. Correlate each visible action with its underlying request; look for client-only paywalls, role gates, MFA gates, hidden routes, disabled controls, and parameters/object identifiers added by JavaScript. Append every new in-scope request to the endpoint catalog and add high-value operations to the operation-candidate ledger. Discovery is not a verdict.

**Controller order:**
1. **Baseline health.** Confirm each available identity still reaches one known authenticated page or API. Save request, status, identity, profile, and UTC time. A live browser is useful but not required when copied auth still works.
2. **Nondestructive browser coverage.** DOM XSS, postMessage, OAuth observation, token leakage, cache behavior, UI-reachable access control, auth-aware infrastructure — without changing credentials or revoking sessions.
3. **Dual-identity access control.** Run the bidirectional matrix when two identities exist.
4. **Reversible state changes.** Prove the normal happy path for the exact operation first, then run workflow, numeric, mass-assignment, method-swap, entitlement, upload UI, and second-order checks against test-owned data. Restore changed values where practical.
5. **Wait on disruptive work.** Logout, revocation, password/email change, reset completion, OTP/MFA attempt counters, resend limits, races, idempotency bursts, and scale checks belong to the tail after stateless agents return.

### Bidirectional cross-account matrix

Run only when both identities are authenticated. Build an identity-object map before replay: for every relevant object type, record at least one A-owned and one B-owned object ID, exact operation, ownership proof, parent/tenant relationship, current workflow state, and whether the operation is read or write. Include tenant/account, primary business object, workflow instance, upload/attachment, invitation/member, subscription/order/booking/entitlement, and status transition whenever the target exposes them. Do not stop after the first convenient object type.

If a required A or B object is missing, attempt the smallest reversible happy-path creation first; save the happy-path request and response before any mutation. If the prerequisite cannot be created, the exact affected operations remain PARTIAL with the gap. Missing child state is not DEAD and does not make workflow or business-logic class N/A when an operation candidate exists.

For each eligible object operation:
1. Prove A can access A and B can access B as controls.
2. Replay B's object through A's identity.
3. Replay A's object through B's identity — this catches asymmetric tenant and role behavior.
4. Try unauthenticated replay when safe and relevant.
5. For writes, use a reversible marker, verify the result from the owner's profile, then restore it. Never use deletion or an irreversible action as the first proof.
6. Record a separate `idor-x` test event per concrete operation and retain both the attacker response and owner-side verification.

If one identity has saved auth but its browser is no longer live, use saved auth for request replay and the other available evidence for verification. Do not re-establish, restart, or relabel a held profile in this phase. Record `partial` when owner-side verification cannot be completed.

When only one identity or none exists, keep object-reference operations in `idor-x-eligible.txt` and record one PARTIAL event per exact shape with `requires two authenticated test identities; available: <count>` plus existing discovery evidence. Use empty eligibility and N/A only when the target has no cross-account object operation at all.

Upload surfaces run in reversible step 4 when present: profile picture, avatar, document, attachment, image, or import. Test oversize, MIME mismatch, `x.php.png`, traversal filename, SVG/HTML rendering, and EXIF. Server-side processing may go to Stage B only when the endpoint is isolated from shared account state.

## Stage B: stateless subagents

Runs in every mode. Start it as soon as eligibility is built, then keep the controller lane moving. Parallelize by independence, not by matrix row count; never spawn one subagent per row. Cap concurrent background subagents at 3-4. Use three or four work bundles filtered to actual eligible shapes:

| Bundle | Good contents | Exclude |
| --- | --- | --- |
| Exposure | public admin/debug, exposed config, information disclosure, bundle secrets | authenticated navigation or mutable account state |
| Infrastructure and protocol | DNS takeover, cloud storage, open backends, WebSockets, unauthenticated access | shared browser or cross-account work |
| Server-input A | SSRF, LFI, redirect, isolated upload processing | workflow, business logic, race, reset, logout, IDOR-X |
| Server-input B | SSTI, XXE, deserialization, JNDI, later opportunistic injection on distinct endpoints | workflow, business logic, race, reset, logout, IDOR-X |

One bundle may contain several independent leads. Queue every lead separately in the lead ledger before dispatch; a subagent returns one JSONL verdict per lead. Fewer than three bundles is correct when the surface is small.

**Subagent contract:** exact URL, field, parameter; the class to test and the matching technique reference; whether the request is unauthenticated or uses an exact copied credential; the OAST URL if the class needs one. Rules for every subagent: never touch the controller's Chrome or any authenticated profile — use curl or scripts; default to unauthenticated work and pass copied auth only for an exact read-only request that cannot rotate tokens, revoke sessions, consume a one-time value, change account state, or trigger an availability counter; never give the same authenticated identity to two active subagents; never run login, OTP, MFA, reset, resend, race, idempotency, rate, or lockout checks; never talk to the user; never write reports; append its own test events as it goes; record provenance before returning the verdict.

**Lead ledger:** one line per lead, appended before spawning: `{id, surface, url/field, class, status: queued|dispatched|confirmed|partial|dead|skipped, agent, report}`. Dedupe against the ledger before spawning a duplicate. On compaction, re-read it to recover state. When a verdict returns, update that lead's existing entry to its terminal status and add evidence/report fields before collecting another completed lead.

## Stage C: chain and scale, after coverage

Run once Stage A and Stage B have verdicts recorded. It is the last thing before close-out and is not optional. The highest-severity findings are often combinations, not single classes: a stored XSS plus a wildcard CORS read is an account takeover; a price-manipulation medium becomes a high once it is shown to scale. Nothing downstream does this for you.

Input: every report, every angle file including PARTIAL ones, the lead ledger, and every `confirmed` or `partial` test event. Ask of every pair: **does A give the precondition B needs?**

| Chain | Becomes |
| --- | --- |
| Upload / stored content + permissive origin or CORS read | account takeover |
| SSRF + open redirect or DNS rebind | cloud metadata, internal service reach |
| Info disclosure (IDs, emails, tenant list) + IDOR | mass extraction rather than one record |
| Auth bypass + IDOR | unauthenticated mass PII |
| Secret in a bundle + an API that accepts it | privileged access with no account |
| Several individually-minor OAuth defects (wildcard redirect_uri, no state, code reuse, unbound redirect_uri) | cross-subdomain code theft, ATO |
| A logic flaw + absence of a rate limit or cap | the same flaw at scale, usually the severity jump |
| Second-order: a value planted in one surface that executes in another | stored impact from a reflected-looking bug |

**Scale pass, last.** For each confirmed medium, ask what makes it a high: can it be repeated, does it reach other tenants, does it touch money or PII in bulk, or can victim interaction be removed. This is hypothesis-driven escalation, not a generic rate-limit sweep. If no confirmed flaw depends on scale, record `not applicable` and send no rate-test traffic. Use test-owned objects and minimum proof; never enumerate real IDs or collect third-party data. For identity-sensitive endpoints, use B only in a dual lane and follow the three-attempt ceiling; in a single or unauth lane, do not run credential, OTP, MFA, reset, or lockout throughput checks. For a non-authenticated or reversible own-resource flaw, use no more than five repeat requests; stop sooner on any availability signal. Do not rotate IPs, accounts, sessions, paths, GraphQL aliases, batches, or custom headers to bypass a counter. Losing B or seeing a throttle ends the scale pass.

**Recording:** same root cause pushed further → edit the existing report, bump severity, add an `## Escalation` section, and add `Escalation of: reports/<file>.md` to the angle file. Genuinely new root cause created by the combination → new report referencing both parents. Chain tried and it does not hold → write it in the angle file as DEAD. Record the chain in the catalog so it is queryable. After every confirmed report has a concrete `## Chain value` result — including `standalone` when no useful combination holds — write the completion record. Do not write it if any report is still unchecked.

## Disruptive tail (after normal coverage)

Do not enter until all cross-account work is terminal and every stateless subagent has returned. This ordering preserves both identities for higher-value coverage. In a dual lane, B becomes sacrificial after normal coverage and must be used for applicable reversible tail checks.

- **Dual:** use B for logout, revocation, reset completion, email/password change, OTP/MFA counter checks, races, and idempotency. Keep A authenticated as clean control; recheck A after each B-side test. Never skip an applicable B-side check to preserve B for close-out.
- **Single:** preserve the only identity. Run reversible logout and old-token replay last. Do not run generic failed-login, OTP, MFA, resend, reset, or lockout counting. A concrete bypass can be tested only with the bounded proof below.
- **Unauth:** authenticated disruptive work is not applicable. Pre-auth bypass checks remain low-volume and must not target anyone except the owned test identity, if one exists.

Build the applicable checklist before running anything: logout, access-token replay, refresh-token replay, protected-resource verification, revocation, `password-email-change`, `reset-completion`, OTP/MFA counters, resend, race, and idempotency. Each item ends `completed`, `partial`, `not-applicable`, or `policy-excluded` with reason and evidence. Dual lane always includes named `password-email-change` and `reset-completion` items; they may be not applicable only when the surface is absent, policy excludes it, or concrete safety/prerequisite evidence blocks it. "Preserve account for close-out" is never a valid reason.

For reportable session behavior, the minimum sequence is: capture pre-logout protected-resource baseline and access/refresh token snapshot; perform normal logout; replay the access token; replay the refresh token; request the protected resource with any newly issued or replayed token. Missing refresh token is `not-applicable`; failure to capture or exercise one that exists is `partial`.

Minimum proof: race or duplicate processing starts with two concurrent requests against a reversible test-owned action, increasing only when the first pair is ambiguous, with a hard ceiling of five requests; identity-sensitive failure checks require a concrete bypass or ATO hypothesis, use B only, and stop after three invalid attempts or one attempt before an advertised lockout threshold, whichever is lower; do not rotate IPs, sessions, endpoint spelling, accounts, or custom headers to evade a counter; do not use A after B reaches any stop signal; do not repeatedly send email or SMS — one delivery proves trigger behavior, a second is allowed only when replay or counter reset is the exact hypothesis.

At the first stop signal (`429`, `Retry-After`, remaining-attempt warning, captcha/MFA step-up, resend cooldown, unexpected `401` from previously valid state, session revocation, password-change effect, or lockout email), preserve the response and headers, mark affected rows `partial` or `skipped`, and continue without that identity. Never wait for a cooldown. If B is lost, A remains available for remaining read-only work. If the single identity is lost, finish unauthenticated and stateless recording rather than blocking the phase.

## UNAUTH lane priorities

When the access contract says UNAUTH (or no usable auth identity exists), Stage A runs only its unauthenticated browser subset: DOM XSS, postMessage, open redirect confirmation, cache deception. For authenticated session, workflow, business-logic, and cross-account classes, retain static, documented, and observed operation candidates as eligible and mark each PARTIAL with the missing-auth prerequisite. Use empty eligibility and N/A only when no relevant operation, sink, or state exists. Stage B still runs, with priorities that do not depend on sessions. Do not retry registration, ask for access, or wait.

Read the target's surface shape first — it changes how hard this mode is worth pushing: `crypto-web3` or `mobile-first` → lean in (most no-account criticals come from these shapes); `saas-b2b` or `consumer-b2c` → work the list but expect thin, and say plainly that the unauthenticated surface was limited; `infrastructure` or `mixed` → judge from the endpoint catalog, not the label.

Priority order, from what no-account findings actually were:
1. **Secrets in publicly downloadable artifacts.** JS bundles and source maps, production API keys, signing secrets, SDK keys, cloud credentials. If the program includes a mobile app and the target is crypto/web3 or mobile-first, an APK/IPA is a publicly downloadable artifact: extract and scan for hardcoded secrets only; anything beyond static secret extraction belongs to the mobile pipeline.
2. **Exposed unauthenticated services.** GraphQL introspection, Prometheus `/metrics`, Spring actuator, Hasura, Supabase with weak RLS, admin panels, Swagger.
3. **Unauth API discovery and BOLA** on public endpoints: every shape in the catalog with no auth state, probed for object access by ID.
4. **Auth bypass on pre-auth endpoints.** Login, activate, reset, verify — endpoints that return real data before a session exists.
5. **CI and supply chain** excluding package-namespace takeover: unpinned installers, mutable tags, workflow injection.

## Skip list and injection demotion

- **Skip outright as standalone:** CORS (note only a credentialed read of real secrets found incidentally); registration/login enumeration, account-existence, and timing/response oracles; rate-limit absence. Note one only when it directly enables an ATO or mass-data chain, in which case it belongs to Stage C.
- **Injection demotion, precisely:** what produced zero confirmed origins across a large corpus was *systematic parameter fuzzing for SQLi, NoSQLi, command, and CSV injection*. That specific activity is demoted: opportunistic only, on parameters already surfaced, after everything above it. It is **not** a demotion of SSTI, path traversal/LFI, or header injection — those sit at normal priority in their own groups. SSTI is server-side RCE; an ImageMagick-driven arbitrary file read was a confirmed critical.

## Bounded non-destructive standard

Non-destructive means no deletion, lockout, denial of service, irreversible change, or spam. It does not mean read-only or own-records-only: GET, POST, PUT, PATCH, and other state-changing requests are in bounds when they are the finding's mechanism. Prove each mechanism on researcher-owned objects first (own account, record, domain), then confirm cross-entity reach on at most three non-owned objects with the smallest request that proves the boundary, then characterize enumerability without bulk collection. For writes on non-owned objects prefer reversible values, restore originals where possible, and record every touched object ID in evidence. Program text such as "stop testing once a flaw could modify data" means stop after this bounded proof and submit; it does not forbid the proof and never requires vendor pre-authorization.

## Angle files and close-out

`hunt/` (or the target folder's notes) is memory across compaction. Write the angle file the moment you pick an angle, before testing; never start a second angle while the first has no file. One angle per file: Angle / Hypothesis / Tried (evidence refs) / Result / Status. Status is the last line and is one of `DEAD`, `PARTIAL`, `SKIPPED`, `CONFIRMED-<SEVERITY>`. `SKIPPED` requires the exact mode or prerequisite reason. Extend a PARTIAL or CONFIRMED in place rather than opening a new file for the same root cause. Recording DEAD ends matters more than recording wins: a dead angle you did not write down costs a later cycle the same hours you just spent.

**Close-out** audits what the sweep covered, validates that reports are well-formed (format only — not triage), confirms or reruns Stage C against the current report digest, writes the handoff notes and close-out ledger, and releases browser profiles by owner prefix. It does not hunt, does not triage, does not rewrite a weak Impact into a stronger claim, and does not delete or downgrade a report. The handoff notes list: untested Tier 1 shapes (highest-value follow-up), classes with a pending remainder, high-value orphan operation candidates, blocked retries when conditions change, partial findings worth another pass, chains not attempted, and notes for later cycles (quirks, dead ends, hosts that always 403, parameters that silently ignore input). The close-out ledger records coverage counts, report health (malformed, duplicates merged, needs evidence, missing provenance, severity inconsistency), Stage C status, angle status distribution, sensitive findings, cleanup, and handoff.

**What NOT to do:** do not chase depth before coverage is recorded; do not leave a tested shape without a test event; do not run a systematic injection sweep; do not chase CORS/enumeration/rate-limit oracles as standalone findings; do not let a subagent touch your Chrome, write reports, or talk to the user; do not spawn more than 3-4 concurrent subagents; do not let two actors use the same identity, object, browser, or mutable workflow concurrently; do not skip bidirectional A-to-B and B-to-A replay when two authenticated identities exist; do not run disruptive auth/race/idempotency/scale checks before cross-account and normal coverage are terminal; do not move a lockout or rate test from B to A after a stop signal, rotate around the counter, or wait for a cooldown; do not skip Stage A wholesale in UNAUTH mode; do not treat UNAUTH as a thin run; do not default ACCESS_MODE to UNAUTH because a parse failed; do not release authenticated profiles before close-out; do not test hosts outside the canonical scope host list; do not add researcher-identifying headers; do not connect to VNC.

**Field kit.** The endpoint catalog and test-event ledger, eligibility and reason files, the coverage matrix, the lead ledger, the angle files, the OAST listener, the browser profiles, and the report format spec.
