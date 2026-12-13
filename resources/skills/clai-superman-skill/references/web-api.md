# Web, APIs, browsers and JavaScript

Use when HTTP/application surfaces exist. OWASP WSTG and ASVS guide tests and control expectations; API Top 10 is a risk lens, not a complete test inventory. Consult the [sources](sources.md) for current documents and deep research. This is the deepest bench in the library: approach order, hypothesis families, payload families, bypass ladders, and proof standards. Load [edge and WAF](edge-waf.md) the moment a WAF/CDN/firewall starts shaping answers.

## How pros approach a web target

1. **Drive the app normally first.** Every role, every workflow, end-to-end, proxied. Capture raw requests/responses. You cannot spot abnormal behavior until normal behavior is muscle memory.
2. **Build the authorization matrix before firing payloads.** Principals × objects × operations × states. Most critical web bugs are authorization and state bugs wearing no payload at all.
3. **Map interpreters.** For each input, name every component that parses it (CDN, WAF, router, framework, validator, ORM/query builder, template engine, browser, worker). Injection and differential bugs live between interpreters.
4. **Test families in yield order.** Auth/session → object/function authorization → business state → injection → file/SSRF → cache/edge → client-side. Adjust when evidence shouts otherwise.
5. **Finish with variants.** Every confirmed bug seeds sibling tests across routes, roles, versions, channels, and workers.

Capture a normal transaction end-to-end before mutating it: raw request, redirects/cookies, identity, object ownership, state transitions and actual result. Preserve source HTML, comments, script references and headers when they matter; readable prose extraction is not forensic coverage. HTTP 200 may be an error, login page, challenge or cached shell.

Reconcile hosts and virtual hosts, protocols, API versions, routes/methods/content types, parameters, cookies, headers, uploads, WebSockets/SSE, GraphQL/gRPC interfaces, callbacks, webhooks, workers, exports, admin/support and mobile clients. A link in JS is a candidate, not a reachable endpoint. Browser restrictions are not server-side authorization.

Use observed schemas, traffic and client code to derive test inputs before brute force. Inspect relevant JS chunks, source maps, generated API clients and service workers when available. Trace source-to-sink behavior and exposed server contracts; public endpoint names, OAuth client IDs and browser API keys are not automatically secrets. Surface expansion method: [recon and surface expansion](recon-surface.md).

For content discovery calibrate nonexistent-path behavior and authenticated/unauthenticated catch-alls. Preserve structured status, size and redirect evidence. Different statuses, content types, method behavior or response shapes can distinguish real surfaces; don't suppress all errors or all 403s. Choose a derived small wordlist before an enormous generic one.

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
2. **Cross-principal:** second controlled principal (same role, different tenant/user) replays it against the first principal's object ID. Read, write, delete, export, share — each separately; read-only BOLA and write BOLA are different bugs.
3. **Unauthenticated:** same request with no credentials, expired credentials, and credentials for a revoked/downgraded principal.
4. **Indirect paths:** same object via list/export/search/download/worker/notification/deep-link. Enforcement that holds on the detail route often fails on exports, bulk endpoints, GraphQL fields, and async jobs.
5. **State variants:** object in each lifecycle state (draft, shared, archived, soft-deleted). Soft-deleted and shared states leak constantly.
6. **Property level (API3:2023):** extra fields in responses (read-side excess data), extra fields accepted on write (mass assignment: `role`, `tenantId`, `verified`, `price`, ownership fields). Send the legitimate body plus one privileged field at a time; verify durable state, not the echo.

For code review or regression tests, trace the authenticated principal to the effective object lookup and decision. Verify the owner baseline and an expected denial for a distinct controlled principal. Use synthetic records, not guessed IDs or customer data. Cover container and child objects, read versus write, and dispatch versus consumption when enforcement differs.

Check transitions that change authority (revocation, downgrade, deletion, sharing, or asynchronous execution) where evidenced. Group equivalent routes only after verifying shared enforcement. If the second principal or source is unavailable, record the coverage gap rather than treating matching statuses as proof.

**ID manipulation families** (try in order; each is a separate experiment): sequential/numeric neighbors; UUIDs harvested from other responses; IDs inside JWTs, cookies, filenames, URLs of emails/notifications; array wrapping (`id[]=`, `{"id":[x]}`) to confuse type checks; duplicate parameters (first vs last wins differently across layers); nested-object IDs (parent checked, child not); GraphQL node IDs and Relay global IDs decoded/re-encoded; bulk endpoints accepting ID lists. Never guess real customer IDs — harvest structure from your own objects.

## Authentication, session, and identity flows

- **Registration/login:** duplicate-account and normalization confusion (case, Unicode, whitespace, email canonicalization), verification-token predictability/lifetime/reuse, login rate limits per account vs per IP vs global, credential stuffing oracles (distinct errors/timing for valid users), password policy enforced server-side on every path including reset and API.
- **Recovery (highest yield):** reset token entropy, expiry, single-use, binding to account and session; host-header and parameter poisoning of reset links; reset via API/mobile/old version with weaker checks; account-linking and invitation tokens accepted after revocation; recovery bypassing MFA while login cannot.
- **MFA/re-auth:** step-up enforced on sensitive changes (email, password, payout, role) server-side; MFA enrollment races; backup-code reuse; "remember device" token scope and revocation; MFA fatigue is social — out of scope unless agreed.
- **Session:** fixation (pre-auth session ID survives login), rotation on privilege change, invalidation on logout/password change/everywhere-logout, cookie flags in context (Secure/HttpOnly/SameSite as defense-in-depth, not findings alone), session binding surprises, concurrent-session behavior, JWT lifetime/refresh rotation and reuse detection.
- **OAuth/OIDC:** redirect URI validation (prefix, subdomain, open-redirect chaining, path traversal in URI), state/nonce enforcement, PKCE downgrade (code flow accepted without PKCE), response-type mixing, client confusion (code/token accepted by wrong client), scope upgrade at token endpoint, account linking by unverified email.
- **SAML/SSO:** signature verification (unsigned assertions, signature stripping, XML signature wrapping), audience/recipient restriction, assertion replay and lifetime, IdP-initiated flow surprises, XML parser differences between SP libraries (research the exact library version; 2024–2025 ruby-saml class bugs were parser differentials).
- **JWT:** algorithm confusion in context (`none`, RS256→HS256 with public key), `kid`/`jku`/`x5u` injection and key selection, weak-secret evidence (never assume; demonstrate acceptance), audience/issuer not verified, token accepted across services/tenants, sensitive data in claims as an observation. A decoded JWT proves nothing; an accepted forged-context token proves everything.

## Injection families: probe, confirm, bypass, prove

General method for every injection class: (1) fingerprint the interpreter with paired benign/malicious grammar probes; (2) confirm with a differential oracle (boolean, error, timing with interleaved controls, or controlled callback); (3) climb the bypass ladder only as far as needed; (4) prove minimal real effect (one owned row/marker), not maximal damage.

- **SQL injection:** contexts (numeric, string, identifier/order-by, LIKE, JSON operators, second-order via stored fields). Probes: quote balance, boolean pairs, error pairs, time pairs with controls. Bypass ladder: case/keyword variation, inline comments, whitespace substitutes, encoding at the right layer, alternative operators/functions per dialect. Confirm dialect from errors/functions before heavy payloads. Blind extraction is slow and noisy — prove with one character/substring of your own data first.
- **NoSQL injection:** operator injection in JSON bodies (`$ne`, `$gt`, `$regex`, `$where` where JS evaluation lives), type confusion (string vs object), auth bypass via operator objects. Oracle: differential login/query results on controlled accounts.
- **Command injection:** separators and substitution per shell, argument injection (values beginning with `-` reaching CLI tools), filename/command construction, blind via controlled callback or timing with controls. Distinguish shell interpretation from direct exec.
- **SSTI:** fingerprint engine with arithmetic probes (`{{7*7}}` family per syntax), then engine-specific sandbox-escape research from primary sources for that exact engine/version. Rendered reflection alone is not SSTI; evaluated expression is.
- **XXE:** XML bodies, SOAP, SVG/DOCX/XLSX uploads, SAML. Internal-entity canary first (safe), then controlled external callback; blind exfiltration only against your own data. Parser hardening varies per library — test the actual deployment, not the format.
- **LDAP/XPath/other interpreters:** filter-context probes with wildcard/balance differentials on controlled directory data.
- **Deserialization:** identify format and library (native serialized blobs, signed cookies, cache payloads); gadget research belongs to the exact library set present. Signed/encrypted blobs shift the question to key custody. See [code and supply chain](code-supply-chain.md).
- **Prototype pollution:** attacker-controlled merge paths (`__proto__`, `constructor.prototype`, nested JSON, query parsers), then prove an actual pollution (polluted property observed server-side) and a consequential gadget. Presence of a merge function is not a finding.
- **Header/response injection:** CRLF in reflected header values, cache-relevant headers, host-header trust (password-reset poisoning, routing, absolute URL generation). Prove with your own response/canary.

**WAF in the way?** Do not spray harder. Read [edge and WAF](edge-waf.md): fingerprint what is blocked, find the parser differential, or go around the edge legitimately within scope.

## SSRF: from callback to boundary

1. **Confirm fetch:** controlled callback URL with unique token; record method, headers, source identity, redirect behavior. A callback proves server-side fetch, nothing more.
2. **Map reachability:** which destinations the fetcher can reach (internal names, link-local, localhost ports) using safe canaries and timing/error differentials. Separately test redirect following, DNS resolution behavior, and allowed-scheme handling.
3. **Bypass ladder** (one dimension per experiment; details and IP-encoding families in [edge and WAF](edge-waf.md) where the filter is edge-side, same logic app-side): alternate URL representations, userinfo/fragment confusion between validator and client, redirect from allowed to internal, DNS rebinding (validator resolves public, fetcher resolves internal — needs controlled DNS), URL-parser differentials per library.
4. **Prove the boundary, not the dream:** internal service reached (which, with what evidence) → metadata endpoint behavior (version requirements, token headers) → credential capability (effective permissions, separately validated). Each arrow is its own proof. Never dump credential sets; use minimum identity proof and secure references. Cloud continuation: [cloud and platforms](cloud-platform.md).

## Files, uploads, and content handling

Trace the whole pipeline: validation (extension, MIME sniffing, magic bytes — which disagree), storage (path construction from filename/metadata, traversal, overwrite), serving (content-type, disposition, domain isolation), post-processing (image/XML/archive converters, antivirus, thumbnailers, workers running later with higher privilege). Families: polyglot files, archive traversal (zip-slip) and symlink entries, SVG/XXE, filename injection into downstream commands/logs, stored XSS via served uploads, race between upload and processing, quota/exhaustion in a test tenant only. Proof: your benign file lands where it must not, or executes where it must not — acceptance messages prove nothing.

## Business logic, state machines, and races

Write the invariant in domain terms: a credit is consumed once; a refund cannot exceed settlement; only the approved artifact can be published; recovery cannot bypass an enrolled factor; the price paid matches the final cart.

Map both visible workflow and hidden sub-states within requests. Attacks: skip/reorder steps, replay completion, interrupt between stages, alter a referenced resource after validation (TOCTOU), negative/zero/extreme quantities and amounts, currency/unit confusion, coupon/credit stacking, workflow via alternate channel (API vs UI vs worker) with weaker checks. GET requests, redirects and middleware may mutate state; single-threaded runtimes can interleave I/O and multiple instances.

For suspected races begin with a sequential baseline and the smallest bounded concurrent test (single-user, own objects, tight parallelism, durable state read-back). PortSwigger's state-machine research applies: look for hidden sub-states (multi-step endpoints sharing one request), session-lock blind spots (different sessions/ips for same account), and single-packet-style synchronization where available. Inspect actual state, not just two success responses. Consider idempotency keys and their scope (per-user? per-endpoint? replay window?). Don't increase concurrency to compensate for an unobserved invariant, or spend real money/create production load to prove a theory.

## APIs specifically: REST, GraphQL, gRPC, WebSocket

- **REST:** version matrix (v1/v2/mobile/internal), method override headers, content-type switching (JSON/XML/form) to reach different parsers, pagination/export bulk variants, filtering/sorting injection, rate limits per operation (sensitive flows: login, OTP, reset — API6:2023), excessive data exposure in list vs detail, undocumented methods on known routes (OPTIONS helps; test PUT/PATCH/DELETE/HEAD behavior deliberately).
- **GraphQL:** introspection (a mapping aid, not a finding); if disabled, field-suggestion and client-query mining. Resolver-level authorization per field/mutation (route middleware does not imply field checks), batching and aliasing against rate limits and duplicate-operation semantics, depth/complexity cost in a test tenant, subscriptions and their ownership, persisted queries, GET-based mutations and CSRF posture, errors leaking SQL/stack as oracle fuel.
- **gRPC/protobuf:** reflection as mapping aid, metadata-based auth per method, message-field authorization mirroring the REST matrix, streaming state.
- **WebSocket/SSE:** handshake authentication, per-message authorization (initial subscribe checked, later messages not), origin checks (CSWSH), topic/channel ownership, replay of captured frames under a different principal.
- **Webhooks/callbacks:** signature verification (secret custody, algorithm, replay window, timing-safe compare cannot be seen black-box — test acceptance of unsigned/wrong/replayed deliveries), SSRF via registered callback URLs, event-type confusion, retry behavior duplicating effects.

## Browsers and client-side

- **XSS:** classify context (HTML, attribute, JS string, URL, DOM sink); prove execution in the real browser context with a harmless marker. Reflected string ≠ execution. DOM XSS needs source→sink trace (location/postMessage/storage → innerHTML/eval/navigation). `postMessage`: check origin and source validation and the sensitivity of the handler. DOM clobbering and prototype pollution need reachable gadgets in the shipped code.
- **CSRF:** state-changing GETs, missing/weak tokens, SameSite interactions, JSON CSRF via simple requests, login CSRF. Proof: victim-equivalent browser session performs the consequential action cross-origin. CORS: prove credentialed cross-origin read of sensitive data; wildcard without credentials is usually an observation.
- **Clickjacking/frame and header issues:** report with actual sensitive action framing where relevant; header-score findings without an attack path are hardening notes.
- **Cache deception/poisoning (web):** deception — trick the cache into storing a victim's authenticated response under a public-looking URL (path confusion, delimiters, static-extension tricks); poisoning — get attacker input into a cached response via unkeyed headers/inputs. Own-account, own-session proofs only; never poison shared caches for real users. Edge mechanics: [edge and WAF](edge-waf.md).

## Parser and interpreter seams

Model transformations in order: CDN -> proxy -> router -> framework -> decoder -> validator -> serializer -> worker/sink. Test a discrepancy only when two components plausibly interpret the same value differently. Relevant dimensions include path normalization, percent/double decoding, Unicode normalization and confusables (security check before normalization is the 2025-class bug), duplicate keys/headers/parameters (first vs last), parameter precedence, content-type negotiation and charset, JSON number/string/null/duplicate-key semantics, XML external entities and canonicalization, host/forwarded headers and HTTP protocol conversion (HTTP/2 → HTTP/1.1 translation).

Keep transport failures separate from application errors. Desynchronization and shared-cache experiments can affect bystanders: prefer local replicas, isolated connections and own-request victim controls; don't indiscriminately poison shared sockets or caches. One timeout does not prove request smuggling. Modern smuggling families (CL.TE, TE.CL, CL.0, TE.0, 0.CL, HTTP/2 downgrade differentials) require paired front/back evidence — see [edge and WAF](edge-waf.md) and [novel research](novel-research.md) before claiming them.

For prototype pollution identify attacker-controlled property paths, reachability of the merge/assignment, actual prototype mutation and a consequential gadget under that runtime. An object containing `__proto__` or use of a merge library is not enough. For XSS distinguish reflection, HTML interpretation and script execution; prove exploit context rather than assuming a string sink always executes.

## Cryptography and configuration in context

Check key custody, randomness, nonce reuse, token audience/lifetime, encryption/authentication composition, insecure fallbacks and verifier error paths when those mechanisms are present. Do not "break crypto" from an algorithm name or label a JWT secret weak without evidence. Use [crypto and contracts](crypto-contracts.md) when the cryptographic protocol is central.

TLS, security headers, verbose errors and software versions may be observations or hardening gaps. Explain their actual security consequence and deployment context; don't substitute header scoring for authentication, authorization and business-flow testing.

## Deepen, then reconcile

A confirmed issue seeds root-cause variants: another resolver, serializer, import/export, batch path, worker, admin action, cached response or old deployment. A chain must have compatible identity, network, timing and data preconditions at each edge. Cross-origin behavior, SSRF and cloud permissions are separate proofs.

Before closing compare the discovered feature/identity/state matrix with tested representatives and justified exclusions. State missing credentials, tenant boundaries, callback visibility, browser/device constraints or untested management planes. No scanner can establish that this matrix is complete.

## When blocked on the web: research the next step

Do not park a web lead because the first payload family failed. Research in this order: (1) the exact error string, header, or status behavior plus framework/library and version — parser and validator behavior is version-specific; (2) PortSwigger Web Security Academy's topic for the mechanism and its research blog for the current variant (desync families now include HTTP/2-translation and h2c seams; JWT research keeps producing key-selection confusions in specific libraries — verify against your build, never assume); (3) disclosed reports for the same stack and feature (OAuth non-happy paths — recovery, linking, and federation edges — remain the top account-takeover source); (4) the library's own test suite and changelog, which often document the intended invariant you are trying to break. Blocked on WAF shaping? Switch fully to [edge and WAF](edge-waf.md) instead of mutating payloads blindly. Every research result must land as a new discriminating experiment in the ledger, or the lead is parked with the source that would reopen it.

**Field kit.** Burp-class proxying with manual Repeater testing is the professional center of gravity; scanners (and template engines) generate hypotheses. Payload references (PayloadsAllTheThings by class, HackTricks per mechanism, PortSwigger Academy for the exact invariant) give probe shapes — always adapted to the observed interpreter. SQL/command automation is used only after manual confirmation of the context, at minimal extraction. If a tool's result and your manual paired control disagree, the control wins.

## Management and debug surfaces (check on every host)

Per host, probe with controls: `/actuator` family (Spring), framework consoles and profilers, `/metrics`, `/health` variants that leak detail, status/server-info pages, API docs UIs in production, GraphQL playgrounds, debug/error pages with stack traces, `/.git` and config/backup artifacts in scope, and cloud/task dashboards. A health endpoint that answers is fine; one that enumerates beans, environment, routes, or heap is an authorization question. When a WAF rule guards the exact path, the normalization moves in [edge and WAF](edge-waf.md) (single-character encoding, suffixes, trailing furniture) are the standard next step — with the least sensitive endpoint proving reachability first.

## Research shelf (open these when stuck)

- [PortSwigger Web Security Academy and Research](https://portswigger.net/web-security) — the exact invariant and current variant for web mechanisms; annual Top 10 techniques for new classes.
- [OWASP WSTG](https://owasp.org/www-project-web-security-testing-guide/) and [ASVS](https://owasp.org/www-project-application-security-verification-standard/) — test procedures and control expectations.
- [OWASP API Security](https://api-security.owasp.org/) — API1-API10 control definitions for authorization work.
- [HackTricks web](https://hacktricks.wiki/en/pentesting-web/index.html) and [PayloadsAllTheThings](https://github.com/swisskyrepo/PayloadsAllTheThings) — per-mechanism tricks and probe shapes; verify everything against this target.
- Your stack's primary sources: framework security docs, library changelogs, and disclosed reports for the same feature.
