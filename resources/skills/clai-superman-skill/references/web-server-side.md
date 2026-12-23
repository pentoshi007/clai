# Server-side: SSRF, uploads, caches, smuggling, and races

Use when the server fetches, stores, caches, or concurrently processes attacker-influenced input. Parent method: [web and API](web-api.md). Shared rule for this whole file: prove the server-side effect (callback, stored poison served to a clean client, durable double-effect) — request acceptance is never the effect.

## SSRF: callback first, boundary second

Blind SSRF claims require an out-of-band callback you control (unique payload per candidate parameter, poll, attribute). Error messages echoing your URL, status differences, and delays are not fetches — retract claims built on them.

1. **Confirm the fetch.** Unique callback per sink; record method, headers, source identity, and redirect behavior. Attribute the callback to exactly one parameter before reporting — batch-fired payloads cannot be attributed.
2. **Blind vs full-read.** Fetch a known-body URL: if the upstream body returns to you it is full-read (higher severity); callback-only is blind and needs an internal reach proof to matter.
3. **Map reachability.** Internal names, localhost ports, link-local/metadata addresses via safe canaries and timing/error differentials. A distinct status from a link-local address (where everything else behaves differently) is reach evidence.
4. **Bypass ladder (one dimension at a time):** alternate IP representations (IPv6, decimal/octal/hex, short forms), DNS names resolving internally, redirect from an allowed host to an internal one, URL-parser confusion (userinfo, fragment, backslash, encoding), wrapped/encoded targets the app decodes before fetching (count the decode passes — that count is often the bug), and DNS rebinding where validator and fetcher resolve separately. Edge-side filters: [edge and WAF](edge-waf.md).
5. **Prove the boundary in steps:** internal service reached → metadata behavior (token/header requirements) → credential capability validated minimally in [cloud and platforms](cloud-platform.md). Each arrow is its own proof; never dump credential sets.
6. **Fetchers hide everywhere:** link previews, PDF/screenshot generators (headless browsers fetch with network privilege — test script-driven callbacks), importers, webhook testers, media processors, and XML parsers ([injection](web-injection.md)). Headless-browser SSRF proves fetch from the renderer; metadata access from that context is the next separate step.

## Try very hard on SSRF

SSRF is a high-value target (and the same intensity applies to any class generally considered critical/high in the target's domain or program): enumerate every type and variation, keep going through filters, and push a confirmed fetch to its deepest in-scope impact.

- **Types:** blind callback-only, full-read, semi-blind (error/status/timing), redirect-chained, DNS rebinding, parser-confusion (userinfo, fragment, backslash, encoding, double decode), alternate IP representations (IPv6, decimal, octal, hex, short forms), scheme abuse (`gopher`, `dict`, `file` where reachable), header-injected targets, and fetchers hidden in previews, PDF/screenshot generators, importers, webhooks and converters.
- **Variations:** try multiple encodings, redirectors, DNS names, ports and URL shapes per sink with a unique callback per candidate; when a filter blocks the normal URL, work the bypass ladder and research the exact fetcher/parser version.
- **Escalate:** callback → internal reach → metadata behavior → credential capability, each edge proven separately; map internal services and local admin APIs reachable from the target.

## File upload and content handling

Trace the pipeline: validation → storage → serving → post-processing. Each stage trusts a different representation, and bugs live between them.

- **Validation differentials:** extension vs MIME vs magic bytes disagree; double extensions, case variants, trailing dots/spaces, and polyglot files (valid image header plus script body) probe which check is authoritative. Test on the actual stack — null-byte tricks are historical on modern runtimes.
- **Storage:** filename/path construction (traversal in names and metadata), overwrite of existing files, archive extraction (zip-slip entries, symlink entries pointing outside the extraction root — test with your own target paths).
- **Serving:** uploads served from the application origin with an executable or HTML content type become stored XSS or code execution; uploads isolated on a separate domain with safe disposition usually do not. Prove by requesting your file and observing how it is served and whether it executes/renders.
- **Post-processing:** image/video/document converters fetch remote references inside files (SVG image hrefs, playlist segments, office-document relationships) — that is SSRF via upload; XML inside office formats is XXE via upload ([injection](web-injection.md)). Processor version bugs need build evidence, not format suspicion.
- **Try multiple variations per stage:** several extension/MIME/magic disagreements, double extensions, case and trailing dot/space variants, polyglots, archive traversal/symlink entries, and serving/execution round-trips before recording blocked.
- **The write-only trap:** a file that is accepted but never served, parsed, or executed is not a finding. RCE requires the execution round-trip; stored XSS requires the victim-context render.

## Web cache poisoning and deception

Own-account proofs only; never leave poison that real users will receive beyond the minimum demonstration, and prefer throwaway cache keys while probing.

- **Find the cache and its key:** cache headers (`Age`, `X-Cache`, CDN status) across repeated requests; vary one input at a time to find unkeyed inputs (headers such as forwarded-host/scheme variants, parameters, cookies) that change the response but not the key.
- **Poisoning:** an unkeyed input reflected into the cached body (links, redirects, scripts) is stored for the next clean request. Confirm by fetching the same URL clean (different session/client) and receiving your marker. Use a unique cache-busting key while testing reflection so you do not store poison under the shared key prematurely.
- **Deception:** dynamic authenticated pages cached under static-looking paths (appended extensions, delimiters, path confusion between origin and cache). Prove your own authenticated content is served to an unauthenticated clean fetch, then stop.
- **Error caching:** an induced error response stored under a shared key is availability impact — demonstrate once, measure TTL, and report blast radius (global/regional/single-cache) from cache headers.
- **Parser seams:** path normalization differences between CDN and origin decide both attacks; coordinate with [edge and WAF](edge-waf.md).

## HTTP request smuggling and desync

High bystander risk: prefer replicas and own-request victim controls; never poison shared sockets/caches indiscriminately to "see if it works."

- **Suitability first:** a front/back pair that parses framing differently (length vs transfer-encoding families, HTTP/2-to-HTTP/1 translation, obfuscated header handling). Single-server targets rarely qualify — say so and move on.
- **Confirmation requires paired evidence:** your smuggled prefix affecting a subsequent controlled request (yours, on a controlled connection), with timing-only claims treated as leads. One timeout proves nothing — and before any probe, send the identical clean request three times: if that baseline varies, the verdict is pool or configuration drift (record it as its own finding) and desync is inconclusive for that path. Any desync signal is provisional until a determinism retest of at least 10 probe repeats plus 5 clean controls on the same connection pattern; clean controls that also flip mean load-balancer drift, not request parsing. A front layer returning 400/422 for an ambiguous shape is a safe-shape negative for that shape — record what was not fuzzed; a gateway "no route" deny means nothing was proxied and nothing was tested.
- **Impact proof:** the effect must land on a request other than the smuggling request itself (your second controlled request is the minimum victim).

## Races and state-machine abuse

Write the invariant first (consumed once, balance never negative, one approval per object). Then:

- **Baseline sequentially,** then the smallest bounded concurrent test on your own objects with durable state read-back. Two success responses are not a double-effect; the ledger/state must show it.
- **Synchronization:** modern single-packet/last-byte-sync techniques collapse network jitter so requests arrive together; session-lock and sub-state research (hidden steps inside one request, locks keyed per-session that parallel sessions bypass) decides where to aim. Keep parallelism tight and total attempts bounded.
- **Hunt sub-states:** multi-step endpoints, limit checks separated from consumption, idempotency keys scoped too narrowly (per-endpoint vs per-operation, replay windows), and alternate channels (API vs UI vs worker) enforcing differently.
- **Calibration:** require reliable reproduction (e.g. repeated successes across trials) on a fresh test account; a one-off timing coincidence is a lead.

## Exceptional conditions and error paths

Send what the code did not anticipate: missing/null/empty/oversized fields, wrong types, interrupted flows, dependency failures you can induce safely (invalid downstream IDs, expired references). What pays is information disclosure in errors (stack, query, internal paths usable as oracles), fail-open authorization when a policy dependency errors, and partial-commit states (granted but not recorded, charged but not fulfilled). Define the recoverable-state expectation, prove the orphaned state on your own objects, and stop — do not induce production outages to prove fragility.

## False-positive killers

- URL echoed in an error is not a fetch; callback or it did not happen.
- Upload accepted is not upload exploitable; show serving/execution/parsing.
- Reflected unkeyed input on a cache-busting key is not poisoning until a clean fetch of the shared key returns it.
- Timing-only smuggling/race claims without state read-back are leads.
- Blind SSRF without internal reach or returned data is low at best — chain it or park it.

## When blocked

Change the oracle before changing payloads: callback listener, second client, durable state, cache headers, and error differentials each reveal different layers. Research the exact fetcher/converter/cache implementation's documented behavior for your version and current bypass writeups (PortSwigger, HackTricks, disclosed reports, practitioner threads on X/Twitter and blogs). SSRF filter at the edge moves you to [edge and WAF](edge-waf.md); cloud credential continuation moves you to [cloud and platforms](cloud-platform.md). Record blocked only after multiple variations and the bypass ladder are exhausted.

**Field kit.** Callback listener with per-sink unique payloads; two clean clients/sessions for cache and race proofs; archive/polyglot crafting for uploads; concurrency tooling with single-packet sync for races; cache-header literacy before any poisoning attempt.
