# Web and API core: approach, authorization, and business logic

Use when HTTP/application surfaces exist. This file is the web core: approach order, the authorization matrix, and business-state testing. Depth lives in companions — load them as surfaces appear: [authentication and session](web-auth-session.md), [injection](web-injection.md), [browser-side](web-browser.md), [API protocols](web-api-protocols.md), [server-side requests and caches](web-server-side.md), [stack playbooks](web-stacks.md). Load [edge and WAF](edge-waf.md) the moment a WAF/CDN/firewall starts shaping answers. OWASP WSTG/ASVS guide control expectations; API Top 10 is a risk lens, not a test inventory.

## How pros approach a web target

1. **Drive the app normally first.** Every role, every workflow, end-to-end, proxied. Capture raw requests/responses. You cannot spot abnormal behavior until normal behavior is muscle memory.
2. **Build the authorization matrix before firing payloads.** Principals × objects × operations × states. Most critical web bugs are authorization and state bugs wearing no payload at all.
3. **Map interpreters.** For each input, name every component that parses it (CDN, WAF, router, framework, validator, ORM/query builder, template engine, browser, worker). Injection and differential bugs live between interpreters.
4. **Test families in yield order.** Auth/session → object/function authorization → business state → injection → file/SSRF → cache/edge → client-side. Adjust when evidence shouts otherwise.
5. **Finish with variants.** Every confirmed bug seeds sibling tests across routes, roles, versions, channels, and workers.

Capture a normal transaction end-to-end before mutating it: raw request, redirects/cookies, identity, object ownership, state transitions and actual result. Preserve source HTML, comments, script references and headers when they matter; readable prose extraction is not forensic coverage. HTTP 200 may be an error, login page, challenge or cached shell.

Reconcile hosts and virtual hosts, protocols, API versions, routes/methods/content types, parameters, cookies, headers, uploads, WebSockets/SSE, GraphQL/gRPC interfaces, callbacks, webhooks, workers, exports, admin/support and mobile clients. A link in JS is a candidate, not a reachable endpoint. Browser restrictions are not server-side authorization.

Use observed schemas, traffic and client code to derive test inputs before brute force. Inspect relevant JS chunks, source maps, generated API clients and service workers when available. Trace source-to-sink behavior and exposed server contracts; public endpoint names, OAuth client IDs and browser API keys are not automatically secrets. Surface expansion method: [recon and surface expansion](recon-surface.md).

For content discovery calibrate nonexistent-path behavior and authenticated/unauthenticated catch-alls. Preserve structured status, size and redirect evidence. Different statuses, content types, method behavior or response shapes can distinguish real surfaces; don't suppress all errors or all 403s. Choose a derived small wordlist before an enormous generic one. Marker discipline applies everywhere: unique random markers (8+ alphanumeric characters, no dictionary words), checked against the baseline before any reflection claim; body-diff, not status-diff, decides bypass claims.

## Hypothesis families and discriminating proof

| Signal/boundary | What to investigate | Proof that changes the conclusion |
| --- | --- | --- |
| IDs, tenant selectors, nested objects | Object/function/property authorization, mass assignment, bulk and indirect references | Controlled A/B identities and tenants; one unauthorized read or benign write; distinguish response shape from real access |
| Login, recovery, invitation, account linking | Identity binding, reset token lifetime, MFA/re-auth, enrollment/recovery equivalence, session fixation/revocation | Trace full takeover boundary using test accounts; check old credentials/sessions after change and rollback |
| OAuth/OIDC/SAML/JWT | Issuer/audience/client/resource binding, redirect validation, state/nonce/PKCE where applicable, signature/key selection, parser differences | Demonstrate an accepted token/assertion for the wrong context; identify exact verifier/configuration; a decoded JWT proves nothing |
| Search/filter/template/query | SQL/NoSQL/LDAP/XPath/template/command injection, unsafe evaluation | Grammar-aware differential or controlled marker/effect; a lone error or generic 500 is insufficient |
| Fetch/import/preview/webhook | SSRF, redirects, URL parser/DNS/time-of-check mismatch, method/header propagation | A uniquely correlated controlled callback with origin evidence; separately prove any internal access or downstream privilege |
| Upload/archive/converter | Type/extension/parser disagreement, filename/path handling, archive traversal, stored execution, postprocessing | A benign controlled file reaches a forbidden location/interpreter or crosses a boundary; upload acceptance alone is not execution |
| Shared caches/proxies | Cache keys versus origin inputs, tenant/auth variance, cache deception/poisoning, request framing differences | Isolated own-session/request sequence shows cross-context effect without contaminating real users |
| Wallet/checkout/approval/quota | Server-authoritative values, order/state constraints, replay/idempotency, partial failure, races | Check durable business state before/after, bounded controlled transactions, sequential versus concurrent controls |
| HTML/DOM/messages | Reflected/stored/DOM XSS, postMessage origin/source checks, DOM clobbering, prototype pollution | Actual attacker-to-sink trace and harmless execution or security-relevant effect in the supported browser context |
| WebSocket/GraphQL | Handshake and per-message auth, subscription ownership, resolver-level checks, batching/alias behavior | Same operation under changed identity/object/state; introspection and batching are features, not findings by themselves |
| Cross-origin requests | CSRF, CORS, origin handling, cookie/site semantics | Real browser proof with victim-equivalent test session and a consequential action/read; headers alone are insufficient |

## Authorization: the matrix that finds non-obvious bugs

Begin with legitimate transactions or schemas. Build a small map of principal, referenced object, operation and enforcement point. Follow each hand-off: a summary page, job-status route and file-download route may all reference the same artifact but authorize it separately. Opaque or server-issued IDs do not prove ownership enforcement. Use OWASP API1:2023 (BOLA) and API5:2023 (function-level) for control definitions.

Test method for every object operation (this exact discipline finds most criticals):

1. **Baseline:** owner performs the operation on their own object. Record full request and durable result.
2. **Cross-principal:** second controlled principal (same role, different tenant/user) replays it against the first principal's object ID. Read, write, delete, export, share — each separately; read-only BOLA and write BOLA are different bugs. When both exchanges are already captured, compare them offline (an identity-diff comparison) before re-probing: the requests must match (same method, URL, body; credentials differ), then diff status and changed top-level response fields ignoring JSON whitespace and key order — never compare credential values. A mismatched request proves nothing about authorization; fix the request first. The deterministic identity-diff/AuthMatrix harness is in [evidence and closure](evidence-reporting.md#deterministic-verification-harnesses).
3. **Unauthenticated:** same request with no credentials, expired credentials, and credentials for a revoked/downgraded principal.
4. **Indirect paths:** same object via list/export/search/download/worker/notification/deep-link. Enforcement that holds on the detail route often fails on exports, bulk endpoints, GraphQL fields, and async jobs.
5. **State variants:** object in each lifecycle state (draft, shared, archived, soft-deleted). Soft-deleted and shared states leak constantly.
6. **Property level (API3:2023):** extra fields in responses (read-side excess data), extra fields accepted on write (mass assignment: `role`, `tenantId`, `verified`, `price`, ownership fields). Send the legitimate body plus one privileged field at a time; verify durable state, not the echo. Compare API responses with what the UI renders for the same object — fields beyond the rendered page are excess data. Test pagination bounds (`?page=1&limit=10000`) and export/search endpoints for the same data the detail view protects.

**Bidirectional replay and the owned-test-account trap.** With two controlled identities, run both directions: prove A can access A and B can access B as controls, replay B's object through A's identity, replay A's object through B's identity (this catches asymmetric tenant and role behavior), and try unauthenticated replay when safe. Record a separate event per concrete operation with both the attacker response and owner-side verification. Owning both accounts is a TEST HARNESS, not an attacker capability: a cross-tenant finding has two independent preconditions — (1) authorization broken (A reaches B's resource given its identifier) and (2) the identifier obtainable by an attacker who controls only their own account or nothing (sequential/low-entropy/predictable IDs, or an ID leaking in a list/search/profile/autocomplete endpoint, JS bundle, error, redirect, or public page). Reading the victim's ID/email/token out of the victim test account because you happen to own it is NOT a source; a high-entropy opaque UUID is not enumerable by itself. Proving #1 alone is a primitive, not a finding; record #2 as the unresolved prerequisite when plausible attacker-visible sources remain untested.

For code review or regression tests, trace the authenticated principal to the effective object lookup and decision. Verify the owner baseline and an expected denial for a distinct controlled principal. Use synthetic records, not guessed IDs or customer data. Cover container and child objects, read versus write, and dispatch versus consumption when enforcement differs.

Check transitions that change authority (revocation, downgrade, deletion, sharing, or asynchronous execution) where evidenced. Group equivalent routes only after verifying shared enforcement. If the second principal or source is unavailable, record the coverage gap rather than treating matching statuses as proof.

**Structured identifiers.** Before fuzzing an endpoint whose input has a visible structure (timestamp, counter, hex segment, UUID, 24-char hex, signed integer), decompose it and test structural or arithmetic variations that keep the format — confirm each oracle step with a second observation. Derive order or distance directly (or by binary search) when an ordering clue exists instead of walking every value, and prefer an in-format variation to an incompatible scalar type that may trip a fatal exception on a fragile server.

**ID manipulation families** (try in order; each is a separate experiment): sequential/numeric neighbors; UUIDs harvested from other responses, JS, emails, and notifications; IDs inside tokens/cookies/filenames; array wrapping (`id[]=`, `{"id":[x]}`) to confuse type checks; duplicate parameters (first vs last wins differently across layers); nested-object IDs (parent checked, child not); GraphQL node/global IDs decoded and re-encoded; bulk endpoints accepting ID lists; indirect references via sort/filter parameters. Never guess real customer IDs — harvest structure from your own objects. High/critical access-control claims require the two-account proof: attacker A's session showing victim B's actual data or mutation effect — a 200 without B's data is a primitive, not the finding.

**Function and role boundaries:** every role transition (guest → user → staff → admin → owner, plus removed users) gets the same matrix. Post-removal access (sessions/tokens surviving org removal), token scope enforcement (minimal-scope tokens calling elevated operations), invitation acceptance by the wrong user or without verification, and internal/undocumented operations that assume a trusted caller are the recurring criticals. Try HTTP method swaps on the same path (GET to PUT/PATCH/DELETE), version downgrade (`/v2/admin` to `/v1/admin`), and batch-operation injection (appending an admin object ID to a bulk body). Server-side parameter pollution — your input interpolated into a backend URL the server calls on your behalf — is tested with URL metacharacters in path/query position and proven by reaching a field/object the front-end never offered.

## Business logic, state machines, and races

Write the invariant in domain terms: a credit is consumed once; a refund cannot exceed settlement; only the approved artifact can be published; recovery cannot bypass an enrolled factor; the price paid matches the final cart.

Map both visible workflow and hidden sub-states within requests. Attacks: skip/reorder steps, replay completion, interrupt between stages, alter a referenced resource after validation (TOCTOU), negative/zero/extreme quantities and amounts, decimal/currency/unit confusion, coupon/credit stacking, price or status fields trusted from the client (including payment-provider redirects and unsigned webhooks — verify signature validation by sending a forged completion for your own test order), workflow via alternate channel (API vs UI vs worker) with weaker checks. GET requests, redirects and middleware may mutate state; single-threaded runtimes can interleave I/O and multiple instances.

For suspected races begin with a sequential baseline and the smallest bounded concurrent test (single-user, own objects, tight parallelism, durable state read-back). Look for hidden sub-states (multi-step endpoints sharing one request), session-lock blind spots (different sessions/IPs for the same account), and single-packet-style synchronization where available. Inspect actual state, not just two success responses. Consider idempotency keys and their scope (per-user? per-endpoint? replay window?). Deep race mechanics: [server-side requests and caches](web-server-side.md). Don't increase concurrency to compensate for an unobserved invariant, or spend real money/create production load to prove a theory.

**Verification and gating flows** deserve explicit tests wherever they appear (email/phone verification, payment confirmation, age/eligibility gates): skip the gate and call the post-gate operation directly, replay one account's verification token on another, and check whether the gate is enforced server-side or only in the UI. Internal/employee surfaces linked from JS, robots, or sitemaps get unauthenticated tests before anything exotic.

## Where the depth lives

- **Identity flows** (login, recovery, MFA, session, OAuth/OIDC, SAML, JWT, credential attacks): [authentication and session](web-auth-session.md).
- **Injection** (SQL/NoSQL/LDAP/command/SSTI/XXE/deserialization/LFI/prototype pollution, RCE composition): [injection](web-injection.md).
- **Browser** (XSS/DOM/postMessage/CSRF/CORS/framing/host-header trust): [browser-side](web-browser.md).
- **Protocols and hidden APIs** (GraphQL, gRPC, WebSocket, shadow/versioned APIs, spec leaks): [API protocols](web-api-protocols.md).
- **Server-side effects** (SSRF, uploads, cache poisoning/deception, smuggling, races, error paths): [server-side requests and caches](web-server-side.md).
- **Framework surfaces** (Next.js/Node, Spring, Laravel, ASP.NET): [stack playbooks](web-stacks.md).

## Parser and interpreter seams

Model transformations in order: CDN -> proxy -> router -> framework -> decoder -> validator -> serializer -> worker/sink. Test a discrepancy only when two components plausibly interpret the same value differently. Relevant dimensions include path normalization, percent/double decoding, Unicode normalization and confusables (security check before normalization is the 2025-class bug), duplicate keys/headers/parameters (first vs last), parameter precedence, content-type negotiation and charset, JSON number/string/null/duplicate-key semantics, XML external entities and canonicalization, host/forwarded headers and HTTP protocol conversion (HTTP/2 → HTTP/1.1 translation).

Keep transport failures separate from application errors. Desynchronization and shared-cache experiments can affect bystanders: prefer local replicas, isolated connections and own-request victim controls; don't indiscriminately poison shared sockets or caches. One timeout does not prove request smuggling.

## Cryptography and configuration in context

Check key custody, randomness, nonce reuse, token audience/lifetime, encryption/authentication composition, insecure fallbacks and verifier error paths when those mechanisms are present. Do not "break crypto" from an algorithm name or label a JWT secret weak without evidence. Use [crypto and contracts](crypto-contracts.md) when the cryptographic protocol is central.

TLS, security headers, verbose errors and software versions may be observations or hardening gaps. Explain their actual security consequence and deployment context; don't substitute header scoring for authentication, authorization and business-flow testing.

## Deepen, then reconcile

A confirmed issue seeds root-cause variants: another resolver, serializer, import/export, batch path, worker, admin action, cached response or old deployment. A chain must have compatible identity, network, timing and data preconditions at each edge. Cross-origin behavior, SSRF and cloud permissions are separate proofs.

Before closing compare the discovered feature/identity/state matrix with tested representatives and justified exclusions. State missing credentials, tenant boundaries, callback visibility, browser/device constraints or untested management planes. No scanner can establish that this matrix is complete.

## When blocked on the web: research the next step

Do not park a web lead because the first payload family failed. Research in this order: (1) the exact error string, header, or status behavior plus framework/library and version — parser and validator behavior is version-specific; (2) PortSwigger Web Security Academy's topic for the mechanism and its research blog for the current variant; (3) disclosed reports for the same stack and feature (OAuth non-happy paths — recovery, linking, and federation edges — remain the top account-takeover source); (4) the library's own test suite and changelog, which often document the intended invariant you are trying to break. Blocked on WAF shaping? Switch fully to [edge and WAF](edge-waf.md) instead of mutating payloads blindly. Every research result must land as a new discriminating experiment in the ledger, or the lead is parked with the source that would reopen it.

**Field kit.** Burp-class proxying with manual Repeater testing is the professional center of gravity; scanners (and template engines) generate hypotheses. Payload references (PayloadsAllTheThings by class, HackTricks per mechanism, PortSwigger Academy for the exact invariant) give probe shapes — always adapted to the observed interpreter. SQL/command automation is used only after manual confirmation of the context, at minimal extraction. If a tool's result and your manual paired control disagree, the control wins.

## Management and debug surfaces (check on every host)

Per host, probe with controls: `/actuator` family (Spring), framework consoles and profilers, `/metrics`, `/health` variants that leak detail, status/server-info pages, API docs UIs in production, GraphQL playgrounds, debug/error pages with stack traces, `/.git` and config/backup artifacts in scope, and cloud/task dashboards. A health endpoint that answers is fine; one that enumerates beans, environment, routes, or heap is an authorization question. Stack-specific depth: [stack playbooks](web-stacks.md). When a WAF rule guards the exact path, the normalization moves in [edge and WAF](edge-waf.md) are the standard next step — with the least sensitive endpoint proving reachability first.

## Research shelf (open these when stuck)

- [PortSwigger Web Security Academy and Research](https://portswigger.net/web-security) — the exact invariant and current variant for web mechanisms; annual Top 10 techniques for new classes.
- [OWASP WSTG](https://owasp.org/www-project-web-security-testing-guide/) and [ASVS](https://owasp.org/www-project-application-security-verification-standard/) — test procedures and control expectations.
- [OWASP API Security](https://api-security.owasp.org/) — API1-API10 control definitions for authorization work.
- [HackTricks web](https://hacktricks.wiki/en/pentesting-web/index.html) and [PayloadsAllTheThings](https://github.com/swisskyrepo/PayloadsAllTheThings) — per-mechanism tricks and probe shapes; verify everything against this target.
- Your stack's primary sources: framework security docs, library changelogs, and disclosed reports for the same feature.
