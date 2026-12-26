# Edge, WAF, CDN and firewall bypass

Use when a WAF, CDN, reverse proxy, API gateway, or network firewall shapes what reaches the origin. The mindset: a WAF is another parser in the chain. You do not "beat" it with louder payloads; you find where its interpretation of the request differs from the origin's, or you reach the origin through an authorized path the edge does not cover. All bypass work stays inside scope and rate limits. A bypass is a test result (this representation reaches the app), not permission to hide attack traffic from the client's own defenders beyond the agreed test design.

## First: know what is blocking you

Fingerprint before bypassing. Different blocks need different answers.

| Observation | Likely layer | Next move |
| --- | --- | --- |
| Managed-rule page, vendor headers/cookies, challenge (JS/captcha) | CDN/WAF edge | Legitimate browser session; test if rules or the challenge blocks you |
| 403 only for certain paths/extensions | Edge routing or app ACL | Map allowed path/method/content-type matrix |
| Payload-dependent 403, benign twin passes | Signature/anomaly rule | Parser-differential ladder below |
| Rate limit / connection drops | Edge rate control or origin firewall | Slow down; distributed testing only if agreed; prioritize manual |
| Timeouts, resets on odd framing | Proxy/backend disagreement or middlebox | Framing differential tests with strict own-request controls |
| Same block from every vantage including browser | Probably app behavior, not WAF | Test as application logic in [web and API](web-api.md) |

Record the exact block page, headers, and triggering dimension (path, parameter, value, header, method, size). "WAF blocked me" without the dimension wastes the next hour.

## The bypass ladder (climb one rung at a time)

Change one variable per request, keep a passing benign twin as control, and note which rung first delivers the payload to the application (application response, not just absence of a block page).

1. **Legitimate access first.** Real browser, real session, real headers. Many "WAF bypass" problems are missing cookies, TLS/client fingerprints, or challenge state. Solve access before evasion.
2. **Representation of the value.** URL encoding (single, double, mixed), Unicode (overlong forms where the stack decodes them, fullwidth/compatibility codepoints folded by NFKC normalization at the backend, confusables, case folding differences), charset declarations, case variation where the interpreter is case-insensitive, whitespace substitutes (tab, newline, comments in SQL/template grammars), null-byte and control characters where the stack tolerates them. The principle is always the same: the WAF normalizes less (or differently) than the origin interprets.
3. **Representation of the request.** Content-Type switching (JSON ↔ XML ↔ form ↔ multipart) to reach a different parser; charset parameters; transfer framing the edge and origin parse differently; HTTP method and method-override headers; HTTP version differences (HTTP/2 → HTTP/1.1 translation at the edge).
4. **Parser differentials (the modern main event).** Duplicate parameters/headers/JSON keys where edge takes first and origin takes last (or vice versa); multipart boundary confusion; XML entity encoding decoded after WAF inspection; YAML/JSON parser disagreements; path normalization differences (`..;`, `%2e`, backslash, double slash, trailing dot/space on Windows stacks, semicolon parameters). PortSwigger's recent top-technique lists and WAFFLED-class research are dominated by this family: test which component sees which request, with paired probes.
5. **Oversized/fragmented delivery.** Only where safe: chunked encoding, parameter size, header counts, multipart part counts — some inspectors stop early. Never use size to DoS; smallest demonstration wins.
6. **Alternate authorized surface.** Same operation via a surface the edge covers less: older API version, mobile/internal API, GraphQL vs REST, WebSocket, direct worker/queue ingestion, a different in-scope vhost. This is surface expansion ([recon](recon-surface.md)), not trickery.

Stop at the first rung that works, record it precisely (exact representation), and use it minimally. Spraying every encoding at every parameter is noise, detection risk, and usually worse results.

**Try very hard before calling it blocked.** A WAF block, 403/4xx or filter is the start of the ladder, not the end. Try multiple variations at each rung (several encodings, several content types, several parser seams, several alternate surfaces), research the exact product/version and current bypasses — including practitioner writeups and threads on X/Twitter, PortSwigger, HackTricks, PayloadsAllTheThings and disclosed reports — and keep a benign twin as control. Record blocked only after the ladder and multiple variations per rung are exhausted, with the layer, dimension, representations tried and research consulted.

## Origin discovery: reaching what the edge hides (in-scope only)

If the engagement includes the origin, test whether edge protection can be sidestepped by reaching it directly. This is a finding about architecture (origin not locked to the edge), proven minimally — not a license to attack out-of-scope infrastructure.

Sources of origin candidates (verify ownership/scope for each before touching): historical DNS (pre-CDN A records persist in passive DNS), Certificate Transparency logs revealing origin hostnames, non-proxied (grey-cloud) subdomains such as mail/FTP/dev pointing at shared infrastructure, SPF/TXT and mail headers leaking sending IPs, favicon/content hashes matched against internet-scan data for in-scope assets, error messages and absolute URLs generated by the origin, SSRF callbacks revealing egress/origin addresses.

Proof standard: one controlled request to the candidate origin with the correct Host/SNI showing the origin answers and does not enforce edge-only access (for example it trusts CDN-injected headers such as forwarded-for/real-IP from arbitrary sources). Report the trust flaw precisely: origin accepts direct traffic, origin trusts spoofable edge headers, or both. Recommend origin lockdown; do not run the whole assessment around the edge unless scope says to.

**Header-trust abuse.** When the origin believes edge-injected identity headers (`X-Forwarded-For`, real-IP, geo, auth headers injected by the CDN/gateway), reaching the origin directly (or via any path bypassing header stripping) can turn into IP-allowlist or auth bypass. Test with your own controlled values; this chains WAF bypass into an authorization finding and must be proven at the application effect level.

## Request smuggling and desynchronization awareness

Front/back framing disagreement (which bytes end the request) can bypass edge auth, poison caches, and hijack sessions — and can injure bystanders on shared infrastructure. Rules: prefer local replicas of the exact proxy/backend pair; use timing-safe, own-request differential probes (CL.TE, TE.CL, and modern single-component variants such as CL.0/TE.0/0.CL and HTTP/2 downgrade seams); one timeout proves nothing — require repeatable, controlled evidence that a second request was affected; never leave poisoned queues/sockets for real users; stop and report to the client immediately if production users could be affected. Research depth: [novel research](novel-research.md), [sources](sources.md).

## Network firewalls and segmentation (tester view)

When the "WAF" is really a network firewall: map what is reachable from your vantage (allowed ports/protocols, IPv6 paths forgotten by policy, VPN/client gateways with weaker rules), test segmentation claims with controlled in-scope endpoints on both sides, and check whether management planes (firewall admin, orchestration, monitoring) are reachable from lower-trust segments. Technique depth: [network and infrastructure](network-infra.md). Do not tunnel around a denial the scope imposed; a refused path is a result, and scope refusals are recorded as not run.

## Rate limits, bot controls, and honest testing

Per-request limits fall to per-operation thinking: batching (GraphQL/API batch semantics), aliases, and alternate channels change effective rates — test whether sensitive operations (login, OTP, reset, coupon) enforce operation-level limits, using owned accounts and tiny counts. Bot challenges: solve access with a real browser/session rather than fingerprint forgery unless the engagement explicitly includes bot-control evaluation. Keep request rates inside agreed limits; a bypass that requires flooding is a DoS hypothesis, not a test.

## Evidence for edge findings

Report: the blocking layer identified, exact bypass representation (one request pair: blocked vs delivered, benign twins attached), whether the protected rule was signature, anomaly, or architecture, the application effect reached (not merely "payload passed"), and the fix direction (normalize before inspection, inspect after full parsing, lock origin to edge, strip/overwrite trust headers at every ingress). "Bypassed the WAF" without the delivered application effect is an observation, not a finding.

## When blocked at the edge: research the next step

Edge work is parser research. Nothing passes: fingerprint precisely which layer blocks (managed rule, anomaly score, challenge, rate, routing) and research that product's inspection model — what it normalizes, where it stops inspecting, which content types it parses — plus current practitioner writeups (X/Twitter threads, researcher blogs, disclosed reports). Payload dies at the origin too: the bug may not exist in that representation; return to [web and API](web-api.md) and change hypothesis, not encoding. One representation passes: minimize it, record the exact differential, and research whether sibling parsers (API gateway, backend framework, worker) share it — "shared-parser confusion," where components reuse parsing assumptions, is an active research theme. Origin hunt fails: deepen [recon](recon-surface.md) sources (history, certificates, mail, grey-cloud names) rather than scanning harder. Still blocked after honest ladder work with multiple variations per rung: record the blocked envelope (layer, dimension, representations tried) and test through an alternate authorized surface. Flooding, challenge-solving farms, and fingerprint forgery are not next steps unless the engagement explicitly scopes bot-control evaluation.

## Determinism and framing retest

A desync or framing claim needs the same determinism bar as a race: three identical clean requests first (varying baseline = drift, not parser safety), then at least 10 probe repeats with 5 clean controls on the same connection pattern; a canary whose clean control also flips is load-balancer drift. A 400/422 rejecting an ambiguous shape is a safe-shape negative for that shape (record what was not fuzzed) and a gateway deny means nothing reached the origin. Full cheat sheet: [external estate lessons](external-estate.md#determinism-before-any-desync-or-noise-sensitive-claim).

## Micro-bypasses practitioners reach for first

Rules are usually written against literal strings; origins interpret. These one-variable moves, tested with a benign twin, resolve a surprising share of "WAF blocked" stalls. Try in order, one at a time:

- **Encode one character.** URL-encode the first letter of a protected path (`/actuator` → `/%61ctuator`) or one keyword character. Many rules match the literal path; many origins decode before routing. Variants: encode a middle character, mix encoded and plain, encode the slash.
- **Double and mixed encoding.** `%2561` (double) where the edge decodes once and the origin twice; UTF-8 overlong and charset tricks only where the stack actually decodes them.
- **Path furniture.** Trailing slash or its removal, `/./` and `//` segments, `..;` and `;` path parameters (Java stacks), trailing dot/space on Windows, `.json`/`.html` suffixes the router strips, case changes where the backend is case-insensitive.
- **Method and type switches.** Same path with another method, method-override headers, or another Content-Type reaching a differently-ruled parser. JSON ↔ form ↔ XML changes the inspecting parser.
- **Header identity.** Where the origin trusts edge-injected headers, supplying them directly (or via any uncovered ingress) can satisfy IP/role checks. Prove at the application effect, never assume.
- **Version and vantage.** The same operation on the old API version, mobile API, or a sibling vhost the rule set forgot.

Management-plane paths are the classic payoff: Spring Actuator (`/actuator` and its `env`, `metrics`, `heapdump`, `mappings` children), framework debug consoles, metrics/health endpoints, and admin panels are often ruled by exact-path WAF rules while the origin normalizes. Treat `env`/`heapdump` as secret-bearing: prove reachability with the least sensitive child first and never dump production secrets to prove the point.

## Deterministic parser-differential battery

When a parser seam is suspected, run a fixed, bounded battery on pinned connections and record each exchange id; these variants are deterministic, not a spray:

- Form charset: `ibm037`, `ibm500`, `utf-16be`, `utf-16le` on the same body.
- JSON escapes: `\uXXXX` forms of protected characters and duplicate keys (first vs last wins).
- Chunked framing: legal chunk splitting and chunk extensions on the same request.
- Multipart: boundary changes and `Content-Disposition` parameter variations.
- Parameter pollution: duplicate parameters in query, form, and JSON (first vs last wins).

Compare each variant with a clean baseline on the same connection pattern; a difference is a bypass candidate, not a finding until the application effect is proven. Record what was not fuzzed when a front layer rejects an ambiguous shape with 400/422.

## Research shelf (open these when stuck)

- [PortSwigger Research](https://portswigger.net/research) — request smuggling, cache, and parser-differential primary research.
- [HackTricks](https://hacktricks.wiki/) — WAF/ CDN bypass and origin techniques per product behavior.
- [PayloadsAllTheThings](https://github.com/swisskyrepo/PayloadsAllTheThings) — encoding and bypass probe families.
- The edge vendor's own docs (rule engine, normalization, inspection limits) and the origin framework's routing/parsing docs — the differential lives between those two documents.
