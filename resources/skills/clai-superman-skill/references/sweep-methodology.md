# Class-complete bug sweep and priority order

Use during Stage 3 testing and Stage 5 severity descent: this is the canonical list of bug classes every in-scope surface is swept against, the order to test them in, and what to do when a control or edge blocks one of them. Technique depth lives in the matching domain guide; this file is the coverage ledger behind it.

## The researcher's mentality (non-negotiable)

Think and work like a top real-world security researcher, not a scanner operator:

- **Own the hunt like a pro.** The job is to find vulnerabilities, not to hand back a clean report. Assume other skilled researchers are working the same scope and would find every valid issue, so treat any in-scope miss as your failure; a clean report is a failed hunt unless the closure gates prove every in-scope surface and applicable technique was exhausted. Use the guides deliberately, think out of the box when the evidence calls for it, and stay efficient with every step.
- **Hunt, don't audit for compliance.** Every surface is an opportunity until evidence refutes it. A clean result is an untested hypothesis, never a win.
- **Try every applicable bug class, every time a condition for it appears.** No class is skipped because the first one came back clean, because it is tedious, or because the first payload failed. Within each class, work every plausible technique, encoding and payload family the context and scope allow; if a new input, role, state or version appears, re-sweep the classes it enables.
- **High-impact first, always.** Prioritize by what a report pays and what breaks the target: auth bypass, object authorization, RCE (including SQLi, command, SSTI and deserialization paths to execution), XSS with real execution or impact, injection to data, SSRF to metadata, secrets and business-logic invariants before the small stuff. Never burn the budget polishing a low-severity observation while a critical class is untested.
- **Research beyond your memory.** Pull current TTPs, bypasses and payload variants from vendor advisories, disclosures, conference work, PortSwigger, HackTricks and useful practitioner blogs; match the exact stack and version, and test what the research suggests while staying in scope.
- **Do not give up on a blocker.** A WAF block, a filtered payload, a 403 or a failed login is the start of the next step, not the end. Research the blocking product and version, apply known effective bypass techniques one variable at a time with a control, try the class elsewhere (another surface, version, channel, oracle), and keep going until the ladder is genuinely exhausted — then record the blocked envelope and immediately move to the next unblocked work.
- **Efficient and genius about it.** No blind spraying, no cosmetic repeats. One discriminating experiment beats ten noisy probes; measure, read the response, learn from it, and let each result choose the next move. Change one dimension per attempt, state the expected effect first, and never re-run the same failing test without a new reason. When the engagement needs hours or a full day, keep working the hardest unproven surfaces with the highest-yield next experiment.
- **Use the environment, try everything yourself first, then ask for the missing human step.** Terminal tooling and browser automation are fair game when available. When proof of a class such as XSS needs real browser execution, first exhaust what you can do yourself — browser automation/headless browser, DOM/source analysis, callbacks, screenshots, console/network capture, alternate oracles — and only then, if a step genuinely requires the operator (authenticated session, click, MFA, approval, viewing a pop-up or output you cannot observe), ask for that exact action, record the surface as blocked/needs-human verification rather than negative, and continue with other unblocked surfaces meanwhile. A capability limit is a gap, never a false negative.
- **Read the references before the surface.** Before testing any surface, enumerate every reference that applies to it from the skill's routing table and `references/` listing (paths are known from the skill), then read each one in full — not just the one obvious guide — and record which were read. Testing from memory or one guide is how variations get missed.
- **Try very hard on high-value targets.** High-value means whatever is generally considered critical/high or high-impact for the target's domain and program — not a fixed list. SQLi, XSS, SSTI, RCE, SQLi-to-RCE, auth/object-control bypass, SSRF, deserialization and file read/write are common examples; any class the program, domain guide or severity taxonomy treats as critical/high qualifies. Such a surface gets maximum priority — test it first — while every class gets maximum effort when its turn comes: enumerate every attack type and variation from your knowledge and current research, then try them all — every SQLi family (error, boolean, time, UNION, stacked, out-of-band, second-order, ORM/raw fragment), every SSTI engine family and syntax, every XSS type and context, every SSRF representation and redirect/parser trick, every command-injection separator and argument-injection path. One or two standard commands are not an attempt; a WAF block, 403/4xx, filter or failed beginner payload starts the bypass ladder, not a verdict. Low and medium classes are not given less effort; only their order is later.
- **A finding is a checkpoint, not the finish line.** After confirming a bug, document it, then actively try to escalate/chain it to higher real-impact severity within scope/rules (SQLi → file read/write → RCE, PII/exposed token → account takeover/priv-esc, SSRF → metadata → cloud credentials/RCE, XSS → ATO, file read → signing key/source/creds) and sibling-check the same pattern on other surfaces. If escalation is impossible or exhausted after distinct attempts, evaluate honestly, record it, leave it, and move on to the next surface/task/target.
- **Honest at every step.** Never fabricate evidence or inflate impact to avoid a negative; an honest, precisely-scoped negative after real work is acceptable, a fabricated finding is not.

## Priority tiers: what to try first, every time

Order work by what a report pays and what breaks the target, not by what is easiest to run. Within a surface, sweep down the tiers; across the estate, finish the tier on every reachable surface before dropping the next tier to the same effort.

| Tier | Classes (sweep these before anything below) |
| --- | --- |
| **P0 — critical / high impact** | Authentication bypass and broken auth (MFA bypass, session/cookie forgery, JWT/`alg:none`, OAuth/SAML redirect and assertion confusion, reset poisoning); object and function authorization (IDOR/BOLA/BFLA, cross-tenant read/write, mass assignment of role/owner/price fields); RCE (command/SSTI/deserialization/expression injection, file upload to execution); SQL/NoSQL injection reaching data; SSRF to internal services or cloud metadata; arbitrary file read/write and path traversal; production secrets and keys in client or artifacts; business-logic invariant breaks (price, balance, quota, refund, approval skip) |
| **P1 — high** | Stored XSS to a privileged viewer or admin surface; CSRF on state-changing actions; XXE; request smuggling and cache poisoning/deception; subdomain takeover on OAuth/CSP/cookie-trust hosts; open redirect chained to token theft; token/secret leakage via logs, Referer, exports; privilege escalation on hosts/services; CI/CD and dependency-confusion paths |
| **P2 — medium** | Reflected/DOM XSS without a privileged sink; blind SSRF without reach proof; rate-limit bypass chained to an oracle; information disclosure that unlocks a P0 path (keys, internal routes, version+build proof with a reachable CVE); IDOR that leaks only low-sensitivity metadata |
| **P3 — low / observations** | Hardening gaps, header gaps, verbose errors, enumeration-only oracles, CORS reflections that read nothing — record as observations, report only when chained into a higher tier |

A tier is a priority, not a filter: P1/P2/P3 classes are still swept on every surface before it is closed. When time is short, spend it on the highest tier with an untested precondition you can satisfy.

Order strictly by severity potential: P0/P1 first, then P2, then P3 — priority is descending by severity, effort is equal for every tier. A low-severity issue obvious by inspection can be documented immediately and queued; a low-severity lead that needs heavy testing is recorded in the surface ledger and tested after the high-priority work. Low is never skipped — only ordered; low and medium classes get the same maximum effort when their turn comes.

Program-specific expectations override the generic tier order when the program explicitly lists what it pays for or rejects: read its accepted classes, impact examples, severity taxonomy, known issues and invalid classes before testing, record them in `scope.md` or the ledger, and put accepted classes and impact first while still sweeping every applicable class. In scope is not automatically payable — a bug without genuine company risk is useless or informational with little chance of payout, and even a technically medium/high issue drops to low/informational/not applicable if it misses the program's demanded impact bar, relies on intended/documented company behavior, or exposes only trivial/test/public data. Think out of the box across all in-scope techniques, variants, and chains to reach real, genuine impact with zero false positives. Critical/High and high-impact Medium bugs carry lower duplicate and informational risk, so prioritize them ahead of lower/no-impact observations while still finding every valid bug across Low, Medium, High, Critical, and Excellent tiers. When a finding falls outside the accepted classes, record it as an observation or chain fuel and note what stronger impact would make it payable.

## Try very hard on high-value targets

High-value classes — whatever is generally considered critical/high or high-impact for the target's domain and program, with SQLi, XSS, SSTI, RCE, SQLi-to-RCE, auth/object-control bypass, SSRF, deserialization and file read/write as common examples rather than a fixed list — are where reports pay and where shallow attempts fail. When a surface supports one, give it maximum priority — test it first — while every class gets the same maximum effort when its turn comes:

- **Enumerate first.** List every attack type and variation the class has from your knowledge plus current research (guides, advisories, PortSwigger, HackTricks, disclosed reports, practitioner threads on X/Twitter and blogs), then test them systematically with a control.
- **Try multiple variations of every type.** SQLi: error, boolean-blind, time-blind, UNION, stacked, out-of-band, second-order, identifier/`ORDER BY`, JSON/operator, ORM raw fragment. SSTI: every engine syntax family and sandbox escape for the fingerprinted engine. XSS: reflected, stored, DOM, blind, mutation, every context and encoding. SSRF: blind, full-read, redirect chain, DNS rebinding, IP encodings, parser confusion, metadata paths. Command injection: separators, substitution, newline, argument injection, blind callback/time.
- **Blocked is a step, not a stop.** A WAF page, 403/4xx, filter, sanitizer or failed beginner payload means change one dimension and continue the bypass ladder — representation, request shape, parser seam, alternate surface, oracle, engine — and research the exact blocker. Record blocked only after the ladder is exhausted.
- **A finding is a checkpoint.** Document it, then actively try to escalate/chain it to higher real-impact severity within scope/rules (SQLi → RCE, PII/exposed token → ATO, SSRF → metadata, XSS → ATO, file read → signing key/source/creds) and sibling-check the same pattern on other surfaces. If escalation is impossible or exhausted after distinct attempts, evaluate honestly, record it, leave it, and move on to the next surface/task/target.

## The class checklist to sweep per surface

Derived from OWASP WSTG (web), OWASP API Top 10 (API), OWASP ASVS (controls), OWASP Top 10 (2025) and CWE (weakness mapping) plus the domain guides. On each surface (route × method × role × state), take the applicable rows and give each one a disposition — tried+refuted with envelope, confirmed, not-applicable with reason, or blocked with prerequisite.

**Input and injection**
- SQL / NoSQL / LDAP / XPath injection; ORM injection; second-order injection through stored data
- OS command and argument injection; template injection (SSTI) and expression-language injection; code injection
- Deserialization (Java/PHP/Python/.NET/Node), YAML/XML deserialization; object injection
- XXE / XML entity expansion and parser differentials; file upload content and parser confusion
- Path traversal / LFI / arbitrary file read/write; path normalization and encoding confusion
- Header injection, CRLF, log injection, email header injection; host-header and forwarded-header trust
- Prototype pollution (client and server); type confusion (scalar vs array vs object; duplicate keys)
- Stored-XSS carriers: filenames, error echoes, profile fields, headers rendered in admin views

**Access control**
- BOLA/IDOR on every object verb (read, write, delete, export, share, bulk); nested and indirect object references; bulk endpoints accepting ID lists
- BFLA/function-level: admin/privileged operations reachable by lower roles; HTTP method swaps; old API versions with weaker enforcement
- Tenant isolation: cross-tenant reads/writes via any channel (UI, API, export, search, GraphQL, worker, cache)
- Missing authentication on internal/undocumented endpoints; forced browsing; feature-flag and debug routes
- Property-level (mass assignment / excessive data exposure): privileged fields accepted on write, extra fields returned on read
- Role-change and account-lifecycle edges: downgraded/removed users, invitation acceptance, impersonation helpers

**Session and identity**
- Authentication entrances: login, API/mobile/legacy login, SSO callbacks, passwordless; enforcement parity across them
- MFA/step-up: enforcement placement, bypass via remember-device/recovery/alternate entrance, OTP reuse and limits
- Session: fixation, rotation, invalidation on logout/password change/revoke-all, cross-portal/cross-service token reuse
- JWT: `alg:none`, RS→HS confusion, weak HMAC secret (offline crack with evidence), `kid`/`jku` injection, scope/audience confusion
- OAuth/OIDC: `redirect_uri` validation, missing `state`/PKCE, code replay, account-linking and email-verification gaps
- SAML: unsigned assertion, signature stripping, XSW, audience/recipient checks, replay
- Password recovery: token entropy, lifetime, single-use, binding, host-header poisoning, bypass of MFA
- Cookie scope: wildcard-domain cookie trust, `Secure`/`HttpOnly`/`SameSite` only when a theft path is proven

**Client side**
- Reflected, stored, DOM XSS; sinks (`innerHTML`, `eval`, navigation, `src`); sanitizer differentials
- CSRF on state-changing GET/POST; token binding; SameSite in a real browser
- CORS: credentialed read from an attacker origin; `null` origin; regex/subdomain trust flaws
- Clickjacking on consequential actions; `postMessage` origin/source checks; DOM clobbering; prototype pollution to gadget
- Open redirect and `window.opener`/postMessage leakage; service-worker and cached-response trust

**Server-side and protocol**
- SSRF (callback first, then internal reach/metadata); DNS rebinding; URL-parser confusion; redirect chaining
- Request smuggling/desync (CL.TE, TE.CL, CL.0, H2 downgrade) with a determinism retest before any claim
- Web cache poisoning/deception; unkeyed inputs; parser seams between CDN and origin
- Race conditions / TOCTOU on balances, quotas, approvals, invitations, one-time actions; hidden sub-states; idempotency-key reuse
- GraphQL: per-field/per-resolver auth, batching/aliasing limits, introspection as recon, mutation-over-GET, exposed playground, nested-object traversal
- gRPC/transcoding: per-method authorization, metadata spoofing, reflection; WebSocket/SSE: per-message auth, cross-site hijacking, subscription ownership, frame-level type confusion/prototype pollution/oversized frames
- Rate-limit trust: header spoofing (`X-Forwarded-For`, `X-Real-IP`) and path-case variants (`/api/`, `/Api/`) bypassing path-keyed limiters — the bypass mechanism is the finding, never a load demonstration
- File processing: archive extraction (zip-slip, symlinks), converters fetching remote references, image/PDF/document parsers
- Error handling and failure modes: stack traces, fail-open authorization on dependency errors, partial-commit states, mass-assignment during error paths

**Business logic and state**
- Workflow step skip/reorder, replay completion, interrupt between stages, alter related resource after validation
- Negative/zero/fractional/extreme amounts, currency and unit confusion, coupon/credit stacking, client-trusted price/status
- Verification and confirmation gates enforced only in UI; signature validation of webhooks and callbacks
- Export/import/restore/purge/transfer endpoints: authorization, data scope, and mass-action abuse

**Infrastructure, cloud, ops**
- Exposed management planes (actuators, debug consoles, dashboards, databases, queues, orchestration) reachable from lower trust
- TLS/DNS/mail: dangling records, zone transfer, IPv6 parity gaps, mTLS header spoofing; weak DMARC only when spoofing is demonstrated
- Cloud: IAM policy and role trust, metadata access, public storage, function/queue triggers, OIDC subject conditions
- CI/CD: untrusted-input injection into privileged workflows, runner and cache trust, mutable action pins, secret leakage
- LLM/AI surfaces: indirect prompt injection, cross-tenant retrieval, tool-broker abuse, MCP tool-description poisoning

## Always try every applicable class — condition, then class

After a surface's first clean result, do not retire it. Enumerate which classes above apply to that surface's actual behavior and test each one with a real experiment (baseline, control, observed effect). A class is "not applicable" only with a cited reason (no such input, no such sink, no such state). When a new parameter, header, role, state, or version is discovered, re-run the applicable rows for it — the class sweep belongs to the surface's envelope, not to the URL alone.

## When something blocks a class: keep going

A block is a step in the attack, not a stopping point. Before recording a class as blocked, run the whole recovery ladder and log each attempt:

1. **Identify the blocking layer.** WAF/CDN, gateway, application, auth, rate limit, network reachability — from the block page, headers, and the exact dimension (path, parameter, value, header, method, size) that triggers it.
2. **Try the known-bypass ladder for that class** (the matching guide's bypass section; for WAF, [edge and WAF](edge-waf.md)): representation (encoding, Unicode, case, whitespace, null/control chars), request shape (content type, method, method-override, HTTP version, chunking), parser differential (duplicate params/headers/keys, path normalization, boundary confusion), alternate authorized surface (old API version, mobile API, GraphQL vs REST, worker/queue ingress, sibling vhost), origin discovery (the edge is not the origin). Try multiple variations at each rung — one encoding or one content type is not the ladder.
3. **Research the blocker by exact product and version.** Search primary sources for the WAF/gateway's inspection model, its known bypass techniques, and its own CVEs, plus current technique writeups (PortSwigger Top 10, vendor research, disclosed reports on the same stack, practitioner threads on X/Twitter and blogs). Apply only the techniques this target's behavior supports, one variable at a time, with a benign control.
4. **Try the same class at a different surface or state.** If a parameter is filtered at the edge but the same operation exists behind an older API version, a batch endpoint, an import, a webhook, a worker or a different role, test there — enforcement rarely matches across channels.
5. **Try a different encoding/parser chain.** Count normalize/validate/consume layers and aim at the seam: e.g. double-URL-encoded value decoded at the origin, JSON duplicate keys where the edge takes first and the origin takes last, multipart filename where the extension check and the executor disagree.
6. **Change the oracle or the engine.** Callback listener, timing with interleaved controls, durable state read-back, second tenant view, or a controlled replica where instrumentation is allowed.
7. **Sibling technique from the same class.** Different payload family, different injection context (header vs body vs cookie vs path), different HTTP verb, different content type, or a related class on the same invariant.
8. **Capability limit is a blocker, not a refutation.** If the class needs a capability you lack (real browser, GUI, human observation), try automated alternatives first; if none exist, record it blocked/needs-human verification with the exact missing capability and human step — never as "not vulnerable" — and continue other surfaces.

Only when the ladder is exhausted for the class on that surface and time-box is spent do you record it as **blocked** with the layer, the representations tried, the research sources consulted, and the exact artifact or access that would unblock it — then immediately move to the next unblocked class or surface. Never stop the engagement on one blocked class; never pad the blocked note with "WAF blocked" without the dimension and the attempted bypasses. Never route around a scope or program-rule denial — that is a refusal, not a bypass target.

## Close-out per surface

Before a surface gets a final disposition, read its record back and confirm:

- the surface's applicable references were searched for and read before the first probe, and recorded;
- every applicable class row has a result (confirmed, refuted-with-envelope, not-applicable-with-reason, or blocked-with-ladder);
- high-value classes got multiple attack types and variations, not one or two standard commands;
- any confirmed class has had its completion-rule chains checked ([operations](operations.md#completion-rules-for-confirmed-primitives)) and its siblings swept (same root cause across roles, versions, channels, endpoints);
- the highest-tier descents have real experiments, not a scanner pass for the record;
- a blocked class names the layer, the attempted bypasses and the research consulted;
- no class was skipped silently — a silent skip is a coverage failure, not a clean result.

## Coverage accounting: proving the sweep is complete

Coverage is a ledger, not a feeling. A dead verdict with controlled evidence is worth as much as a confirmed one, because it stops later work from re-testing it. Full mechanics are in [coverage accounting](coverage-accounting.md); the rules that change how you sweep:

- **Canonical test vocabulary.** Every endpoint-scoped class maps to exactly one canonical test name (38 classes: `ssrf`, `ssti`, `xxe`, `deser`, `jndi`, `lfi`, `redirect`, `upload`, `idor`, `idor-x`, `unauth-access`, `id-walk`, `path-bypass`, `method-override`, `api-version`, `func-level`, `graphql-authz`, `jwt`, `session`, `oauth`, `pwreset`, `token-leak`, `siwe`, `preauth-bypass`, `numeric`, `massassign`, `race`, `idempotency`, `workflow`, `method-swap`, `entitlement`, `domxss`, `cswsh`, `cache`, `header-inj`, `second-order`, `api-abuse`, `injection`). Do not substitute aliases.
- **Endpoint-scoped versus target-scoped.** Nine rows are target-scoped sweeps that never belong to one shape: `public-admin-debug`, `exposed-code-config`, `information-disclosure`, `dns-takeover`, `cloud-storage`, `open-backends`, `bundle-secrets`, `auth-aware-infra`, `websockets`. Each gets its own angle file and machine-readable record; do not combine several into one.
- **Eligibility per class.** Build each class's eligible set from the union of endpoint catalog, observed traffic, API docs/GraphQL operations, JS/source-map candidates, and SPA route manifests, filtered by the class's required sink or state. Write an eligibility file and a reason file for every class — missing eligibility means the class was never routed, not that it had zero work. Every operation candidate whose `classes` array contains the class must appear; only a schema-valid orphan exclusion (`duplicate`, `policy-excluded`, `third-party`, `parser-artifact`) can exempt it. Static-only discovery, no live request, missing identity/object/state, or a blocked prerequisite never qualify — those produce a `partial` event for the exact shape.
- **Test events and evidence contract.** Every exact shape tested gets its own test event bound to its exact shape (`evidence_shape`), with `result` exactly `confirmed | dead | partial | skipped`. `confirmed`/`dead` require existing evidence; `confirmed` also requires `attack_evidence`, `baseline_evidence` for differential/auth/access-control/workflow/business-logic claims, and `verification_evidence` when the claim changes state or depends on owner-side observation. `partial` requires the exact gap and evidence for work completed; missing account/object/state/browser/owner verification is PARTIAL, not DEAD. `skipped` is only for explicit policy exclusion. `N/A` exists only at class eligibility level; `PENDING` means no controlled terminal verdict. A challenge page (403/406/captcha/login HTML) is not DEAD: replay once through authenticated CDP or in-page `fetch` and save both responses, or mark the shape PARTIAL.
- **Stage A / B / C.** Stage A is the controller lane, serial across browser state: baseline health → nondestructive browser coverage → dual-identity access control → reversible state changes → disruptive tail. Stage B is stateless subagents in 3-4 bundles (Exposure, Infrastructure/protocol, Server-input A, Server-input B), never touching the controller's Chrome, defaulting to unauthenticated work, never sharing one authenticated identity between two active subagents, never running login/OTP/MFA/reset/race/idempotency/rate/lockout checks, never writing reports. Stage C is the chain and scale pass after coverage — not optional.
- **Bidirectional cross-account matrix.** With two identities: prove A→A and B→B controls, replay B's object as A, replay A's object as B, try unauthenticated replay, use reversible writes and verify from the owner's profile, and record a separate `idor-x` event per operation with both attacker and owner-side evidence. Missing child state is PARTIAL with the gap, not DEAD and not N/A.
- **Disruptive tail after normal coverage.** Logout, revocation, reset completion, email/password change, OTP/MFA counters, resend, races, and idempotency run last. In a dual lane B is sacrificial and A stays the clean control; in a single lane preserve the only identity; never transfer a lockout test from B to A, rotate IPs/sessions/headers to evade a counter, or wait through a cooldown. Stop at the first availability signal (429, `Retry-After`, remaining-attempt warning, captcha/MFA step-up, resend cooldown, unexpected 401, session revocation, password-change effect, lockout email) and record the affected class partial/skipped.
- **UNAUTH lane priorities.** Secrets in publicly downloadable artifacts → exposed unauthenticated services → unauth API discovery and BOLA → auth bypass on pre-auth endpoints → CI/supply chain (excluding package-namespace takeover). Surface shape matters: `crypto-web3`/`mobile-first` lean in; `saas-b2b`/`consumer-b2c` expect thin; `infrastructure`/`mixed` judge from the catalog.
- **Skip list and injection demotion.** Skip as standalone: CORS (note only a credentialed read of real secrets found incidentally), registration/login enumeration and account-existence/timing oracles, rate-limit absence. What is demoted is *systematic parameter fuzzing for SQLi, NoSQLi, command, and CSV injection* — opportunistic only, on parameters already surfaced, after everything above it. SSTI, path traversal/LFI, and header injection are not demoted; they sit at normal priority in their own groups.
- **Bounded non-destructive standard.** No deletion, lockout, denial of service, irreversible change, or spam. State-changing requests are in bounds when they are the finding's mechanism: prove on researcher-owned objects first, then confirm cross-entity reach on at most three non-owned objects with the smallest request that proves the boundary, then characterize enumerability without bulk collection. Prefer reversible values, restore originals where possible, record every touched object ID. Program text such as "stop testing once a flaw could modify data" means stop after this bounded proof and submit; it never forbids the proof or requires vendor pre-authorization.
- **Chain stage and scale pass.** After coverage, ask of every pair of confirmed/partial findings: does A give the precondition B needs? Known shapes: upload/stored content + permissive origin or CORS read → ATO; SSRF + open redirect/DNS rebind → metadata/internal reach; info disclosure + IDOR → mass extraction; auth bypass + IDOR → unauth mass PII; bundle secret + accepting API → privileged access; several minor OAuth defects → cross-subdomain code theft; logic flaw + missing cap → severity jump; second-order plant/execute → stored impact. Then the scale pass: for each confirmed medium, what makes it a high (repeatable, other tenants, money/PII in bulk, victim interaction removable)? Hypothesis-driven, not a generic rate-limit sweep; no confirmed flaw depends on scale → record not applicable and send no rate-test traffic. Every confirmed report gets a concrete `## Chain value` result, including `standalone`.
- **Angle files and close-out.** Write the angle file the moment you pick an angle, before testing; one angle per file with Angle / Hypothesis / Tried / Result / Status (`DEAD`, `PARTIAL`, `SKIPPED`, `CONFIRMED-<SEVERITY>`). Recording DEAD ends matters more than recording wins. Close-out audits coverage, validates report format (not triage), confirms or reruns Stage C against the current report digest, writes handoff notes (untested Tier 1 shapes, pending classes, orphan candidates, blocked retries, partial findings, chains not attempted, dead ends) and the close-out ledger, and releases browser profiles by owner prefix.

**Field kit.** The domain guide for each class (rung of its bypass ladder), the tech fingerprint for exact versions, disclosed reports and current technique research for the stack, a benign control for every bypass probe, and the engagement ledger to record each class disposition as it lands.
