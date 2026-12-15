# Stack playbooks: Next.js/Node, Spring, Laravel, ASP.NET

Use after fingerprinting the framework — stack-specific surfaces beat generic payload lists. Parent method: [web and API](web-api.md). Fingerprint from headers, error pages, bundle metadata, and cookie names; confirm version from deployed artifacts, not banners alone. Every stack claim needs the same paired controls as generic testing.

## Next.js and React SSR

- **Fingerprint:** `x-nextjs-*`/`x-powered-by` headers, `__NEXT_DATA__`, build ID in page source, `/_next/static/` chunks and source maps (maps are recon — mine routes/props, do not report the map alone).
- **Server Actions:** action IDs harvested from HTML/bundles can be called directly. The bug is an action that assumes the UI checked auth — call it unauthenticated/low-privilege and prove the mutation or data return server-side.
- **Middleware bypass:** middleware matchers often exclude static/data paths. Test protected routes via `/_next/data/<buildId>/...json`, encoded/underscore path variants, and middleware-skip headers where the version honors them (the `x-middleware-subrequest` class — check the deployed version against the fixed ranges before claiming). Prove with the protected body, not a status code.
- **Image optimizer SSRF:** `/_next/image?url=` fetches server-side, but allowlisted remote patterns reject by default (400 is the allowlist working). Confirm only via unique callback or internal-vs-external body differential ([server-side](web-server-side.md)); a 200 returns an optimized image, not the upstream body.
- **Data leakage:** `/_next/data/` JSON and RSC/flight payloads may carry server props never meant for the client; ISR/cache behavior can serve one user's rendered page to others — prove with two controlled sessions.
- **Env leakage:** only `NEXT_PUBLIC_`-prefixed values belong in bundles; server env values appearing in shipped JS are a source leak ([recon](recon-surface.md)).

## Node.js and Express

- **Prototype pollution:** merge/query-parser paths accepting `__proto__`/`constructor.prototype` via JSON bodies and bracket query notation. Confirm pollution in a subsequent request's behavior, then hunt the gadget (template options, child-process options, auth defaults). Full method: [injection](web-injection.md).
- **Template SSTI:** EJS/Pug/Handlebars contexts reaching user input; arithmetic probe first, engine-specific escape second ([injection](web-injection.md)).
- **Trust proxy:** `X-Forwarded-For` trusted for IP allowlists/rate limits — prove the control actually flips with a spoofed header on your own requests.
- **Command surfaces:** converter/ping/exec-style endpoints and argument injection into spawned tools ([injection](web-injection.md)).
- **File reads:** `/proc/self/environ` and cwd-relative reads via any LFI leak environment and keys — treat recovered cloud keys under [cloud and platforms](cloud-platform.md) validation, never use beyond identity proof.

## Spring Boot (Java)

- **Fingerprint:** Whitelabel error page, `X-Application-Context`, actuator root listing. Probe base-path variants (`/actuator`, `/manage`, custom prefixes) with content-type discipline: a 200 HTML login/Whitelabel page is not an exposed actuator — require actuator-shaped JSON.
- **Actuator ladder (least sensitive first):** `health`/`info` (usually benign) → `mappings`/`beans`/`configprops` (architecture disclosure) → `env` (secrets — prove reachability with the least sensitive child first; never dump production secrets to prove the point) → `heapdump` (contains in-memory secrets; download only within scope and handle as secret material) → state-changing `refresh`/`shutdown`/`loggers` (test authorization, prove minimally, never shut down production to prove you can).
- **Writable env + refresh:** where `env` accepts writes and `refresh` is exposed, property injection can reach code execution — chain proof required, each edge separately.
- **SpEL injection:** expression syntax in user fields evaluated server-side (`#{...}`/`${...}` families). Arithmetic evaluation proves injection; execution proof via controlled callback, since exec output rarely reflects.
- **H2 console / Jolokia:** exposed consoles are authorization failures with execution potential — prove the console accepts your session and can run a harmless query/command; default-credential attempts only within agreed limits.
- **Version CVEs (Spring4Shell class):** data-binding RCEs need exact version + deployment shape (JDK, container) proof; banner matching alone stays an observation ([triage](triage.md)).

## Laravel (PHP)

- **Fingerprint:** cookies, error pages, `/_ignition` and Telescope/Horizon paths, `.env` exposure probes.
- **Debug mode:** Ignition/debug pages leak environment and can reach execution in known version ranges — prove with version evidence and the least invasive check; `.env`/`APP_KEY` disclosure is critical because the key forges cookies and decrypts data — validate by identity proof, not by using harvested secrets broadly.
- **Telescope/Horizon:** exposed dashboards disclose requests/jobs and can expose queue control; authorization proof is viewing another context's data or acting on jobs.
- **Signed URLs and mass assignment:** tamper signed-URL parameters (signature must fail), and Eloquent mass assignment via extra fields on create/update ([web and API](web-api.md) property-level matrix).
- **Cookie deserialization:** where `APP_KEY` is known or cookie format is unsigned, the question is key custody — see [injection](web-injection.md) deserialization.

## ASP.NET and IIS

- **ViewState:** signed-only (MAC without encryption) plus a recoverable `machineKey` (config disclosure, error-log leaks) composes to deserialization RCE. Each half alone is a lower finding — claim the half you proved and name the missing half.
- **Debug/diagnostic handlers:** `trace.axd` and `elmah.axd` exposed with live tokens/connection strings in entries is credential disclosure; stack traces alone are low. Require the actual sensitive content before rating highly.
- **Request-validator illusions:** validators blocking `<` in query strings push XSS testing into bodies, cookies, headers, and multipart filenames — validator rejection is not output encoding ([browser](web-browser.md)).
- **Legacy handlers:** CMS upload handlers (Telerik-class), WCF metadata (`?wsdl`/`?mex` anonymously enumerable while operations require auth), and XMLRPC-style alternate entrances ([authentication and session](web-auth-session.md)).
- **NTLM information disclosure:** anonymous NTLM/Negotiate challenges leaking internal domain/forest names — recon value feeding [identity and AD](identity-ad.md); rate it as disclosure, not compromise.

## SharePoint

SharePoint inherits all ASP.NET issues plus its own farm surface (anonymous context-info digests, legacy SOAP services, layout pages with signed-only ViewState). It is covered with the other enterprise appliances in [enterprise appliances](enterprise-appliances.md) — fingerprint SharePoint headers/`/_layouts/` and pivot there.

## False-positive killers (all stacks)

- Framework fingerprint plus CVE headline is not applicability: version, deployment shape, and reachable path must all match.
- Debug/actuator/spec endpoints returning login pages or shells are not exposed — require the real body.
- Source maps, build IDs, and version strings are recon until they unlock a tested operation.

## When blocked

Read the framework's own security docs and changelog for the deployed version (middleware semantics, actuator defaults, validator behavior changed across versions), then design one discriminating test. Management-plane paths blocked at the edge move to [edge and WAF](edge-waf.md) normalization moves.

**Field kit.** Version fingerprinting from deployed artifacts; actuator/spec enumerators as hypothesis generators; framework-specific tooling (ViewState, SpEL, Server Action callers) only after manual confirmation of the surface.
