# Browser-side: XSS, DOM, CSRF, CORS, and framing

Use when the boundary is enforced (or broken) in the browser: rendered content, DOM code, cross-origin requests, and embedded contexts. Parent method: [web and API](web-api.md). Browser claims are proven in a real browser, never from response text alone.

Use the available browser tooling to drive the page; try every automated option first (see Capability limits and human assistance). When the proof needs a human step — an authenticated session, click, MFA prompt or browser approval — ask the operator for that exact action and keep testing other in-scope surfaces while waiting.

## XSS: execution is the finding

Classify before payloading: reflected, stored, or DOM-based; and the context — HTML body, attribute, JavaScript string, URL, or template. Probe sanitizer behavior with a unique random marker (8+ alphanumeric characters, no dictionary words — common words collide with page content and manufacture false reflections). Check the baseline page for your marker before claiming reflection.

- **What counts:** script execution in the real browser context, shown with a harmless marker (domain/callback proof). Encoded output, URL-encoded payloads sitting inert in attributes, and rejected input are correct defenses — retract those claims.
- **Blind/stored:** plant unique callback beacons per sink (profile fields, filenames, headers, error parameters, log-viewed fields) early, keep the listener open, and attribute callbacks by sub-tag. A callback with a browser user-agent is execution; silence after a fair window is a negative for that envelope.
- **Sanitizer probing:** where rich text is allowed, test which tags/attributes survive and whether dangerous combinations (SVG/MathML namespaces, `srcdoc`, style contexts) slip through the allowlist. Framework sinks (`innerHTML`, `dangerouslySetInnerHTML`, template rendering) need a source-to-sink trace in shipped code.
- **Impact calibration:** self-XSS and victim-click-plus-paste constructions are low or invalid on most programs. Stored execution in another role's view, especially admin/support tooling, is the severity driver — prove whose browser runs it.

## Try very hard on XSS

XSS is a high-value target (and the same intensity applies to any class generally considered critical/high in the target's domain or program): enumerate every type and context, then try multiple variations of each before moving on.

- **Types:** reflected, stored, DOM-based, blind/stored-for-admin, mutation XSS, self-XSS only when it chains into a real victim flow, and non-HTML contexts (attribute, JavaScript string, URL, template, CSS, JSON, PDF/email/export renderers).
- **Variations:** context-specific breakouts, encoding and filter bypasses, sanitizer differentials (namespaces, `srcdoc`, style contexts, allowed-tag gadgets), framework sinks and client-side template injection, WAF bypass representations ([edge and WAF](edge-waf.md)).
- **Blocked is a step:** CSP, sanitizer, WAF or 403 means change context, sink, role, rendering surface or encoding and research the exact sanitizer/framework version — not "no XSS".
- **Escalate:** prove execution in a real browser, then push to account takeover (CSRF-token read, email/password change, admin state mutation), privilege escalation or mass victim impact, and sweep sibling sinks for the same root cause.

## DOM vulnerabilities

- **Source→sink tracing:** sources (`location`, `document.referrer`, storage, `postMessage`, fetched data) into sinks (`innerHTML`, `document.write`, `eval`-family, navigation, `src` assignment). Read the shipped bundle; minified code still shows the seam.
- **`postMessage`:** listeners without strict `event.origin` equality (substring/`endsWith`/regex checks fall to look-alike hosts), and senders broadcasting secrets to `'*'`. Prove from an attacker page you control: drive the listener into its sink, or capture the leaked secret cross-origin.
- **DOM clobbering:** markup-only injection that overwrites globals the app later feeds into URLs/HTML/eval. Needs both halves: a clobberable global and a reachable sink in real code.
- **Service workers and client templates:** same-origin script registration scope, cached-response trust, and client-side template injection where server data is re-rendered unsafely.
- **CSS injection:** where style input is allowed, attribute-selector exfiltration is slow and conditional — claim only demonstrated character recovery, not theoretical selectors.

## CSRF: the victim's browser must do it

Prove a consequential state change driven cross-origin in a victim-equivalent session. Work the real defenses in order: token presence and binding, SameSite behavior in the actual browser, method and content-type constraints, and custom-header requirements. A raw HTTP client replaying your own request without the token proves the token is not checked for your client; the browser PoC proves exploitability — know which claim you are making. Login CSRF, JSON APIs reachable via simple requests, and state-changing GETs are the usual live paths. GET-based GraphQL mutations and webhook-style endpoints deserve the same test ([API protocols](web-api-protocols.md)).

## CORS: only credentialed reads pay

Test origin handling with your own session: arbitrary-origin reflection, `null` origin, subdomain/regex trust flaws, trusted insecure (`http`) origins, and preflight authorizing state-changing methods/headers. Curl shows headers; only a browser enforces CORS — every claim needs a browser PoC that actually reads a sensitive authenticated body cross-origin. Wildcard without credentials, and reflection you cannot serve content from, are observations. Reading a CSRF token cross-origin chains CORS into CSRF; reading tokens/PII is the direct impact.

## Clickjacking, HTML injection, and framing

Framing a sensitive action (with the action actually completable framed) is the finding; a missing header on a read-only page is hardening. HTML injection that renders markup without script execution is its own lower class — do not inflate it to XSS, and do not dismiss it where injected markup enables phishing forms or clobbering. Distinguish the three explicitly in reports.

## Host-header and absolute-URL trust (browser-visible half)

Where the app builds absolute URLs from `Host`/forwarded headers, the browser-visible consequences are poisoned links and cache entries; the account-takeover half (reset poisoning) lives in [authentication and session](web-auth-session.md), and cache mechanics in [server-side requests and caches](web-server-side.md). Prove with your own mailbox/cache key, never by reflecting the header back.

## False-positive killers

- Payload present but encoded/inert is a defense working.
- `%22`-style URL encoding inside an attribute does not decode into an event handler.
- A scanner's "possible XSS" without browser execution is a lead.
- CORS headers without a browser-read body are not data theft.
- CSRF without a demonstrated state change in a victim-equivalent session is unproven.

## Capability limits and human assistance

You may be a terminal agent without a GUI or human eyes. That is a capability gap, never evidence that XSS is absent.

- **Try everything you can do yourself first:** browser automation or a headless browser (Playwright/Chromium, agent-browser, chrome tools when available), DOM/source-to-sink analysis of shipped bundles, callback beacons for blind/stored XSS, screenshots, console and network capture, response differentials, and alternate oracles (state read-back, second viewer, export/PDF renderers).
- **If execution proof truly needs a human** (real logged-in browser, clicking a link, seeing a dialog/pop-up, observing a console or network result you cannot capture), ask for that exact step with the exact URL/payload and what to observe, record the surface as blocked/needs-human verification with the missing capability, and keep testing other unblocked surfaces meanwhile.
- **Never convert "I could not run or observe it" into "not vulnerable".** A surface that could not be tested because of tooling limits is untested, not refuted; state the tested envelope and the exact missing capability.

## When blocked

Read the exact shipped code path (bundle, source map) instead of guessing payloads; research the sanitizer/framework version's known differentials and current bypass writeups (PortSwigger, HackTricks, disclosed reports, practitioner threads on X/Twitter and blogs); change context (different sink, different role's view, different rendering surface such as email/PDF/export) and try multiple variations before recording blocked. If no browser automation is available, do not record a negative — record blocked/needs-human verification with the exact payload and observation step. Sanitizer and WAF shaping at the edge: [edge and WAF](edge-waf.md).

**Field kit.** A real browser (plus automation to prove navigation/execution claims), DOM inspection tooling in the proxy suite, a controlled origin to host PoCs, and a callback listener with per-sink tags for blind cases.
