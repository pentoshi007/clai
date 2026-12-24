# Recon and attack-surface expansion

Read this whenever the target inventory feels "found" — it almost never is. Recon is not a phase you finish; it is the generator that feeds the frontier for the whole engagement. Work passive → active, cheap → noisy, always inside scope. Every technique below produces candidate surfaces for the ledger; none of them is a finding by itself.

## The four expansion axes

1. **Horizontal** — more targets owned by the same organization in scope: root domains, subdomains, virtual hosts, sibling applications, partner/API hosts, admin and support planes, staging/dev/legacy hosts that share auth or data.
2. **Vertical** — more of one target: routes, methods, parameters, headers, cookies, content types, API versions, object states, roles, file handlers, WebSocket/GraphQL/gRPC operations, workers and callbacks.
3. **Historical** — what existed before: archived pages and JS, old API versions still routed, deprecated endpoints, backup/config artifacts, previous mobile builds, leaked documentation in scope.
4. **Client-side** — everything shipped to the client: JS bundles and source maps, mobile apps, desktop clients, browser extensions, generated SDKs. Clients call endpoints the web UI never links.

Stop an axis only when its generators are exhausted and candidates are dispositioned. Finding subdomains is not recon; processing everything they imply is.

## Passive discovery (no target packets beyond public data)

Do these first; they are free, quiet, and often decisive.

| Source | What to extract | Watch out |
| --- | --- | --- |
| Certificate Transparency (crt.sh, Censys) | Subdomains, forgotten hosts, internal names on public certs, origin candidates | Cert existence is not reachability or scope |
| DNS (passive DBs, zone data in scope) | Historical A/AAAA/CNAME, mail/VPN/dev names pointing at shared infrastructure | History may be stale; verify before testing |
| Search engines / dorking in scope | Indexed admin panels, docs, API references, error pages, exposed files | Respect scope; search results are leads |
| Public code/docs (org repos, docs sites, changelogs) | Routes, API versions, feature flags, auth flows, deprecated features | Public code may differ from deployment |
| Wayback / archives | Old routes, removed endpoints, historical JS and parameters | Old does not mean still routed — verify cheaply |
| ASN / IP ranges in scope | Sibling services, shared hosting, forgotten servers | Shared hosting means neighbors may be out of scope |
| App stores / package registries | Mobile builds, release notes, API hosts, support URLs | Old builds may call retired but live APIs |
| Job posts / engineering blogs | Stack, vendors, internal tooling, architecture hints | Color, not test targets |

## Active discovery (packets to in-scope targets)

Calibrate first. Request a certainly-nonexistent host/path/object and fingerprint the catch-all (status, size, hash, redirect, headers, error shape). Discovery without calibration manufactures thousands of fake endpoints from one SPA shell or WAF page.

- **Hosts/vhosts:** subdomain enumeration from combined passive sources, then resolution; virtual-host probing only on in-scope IPs with in-scope hostnames; certificate/SNI and favicon/content fingerprints to cluster hosts by backend.
- **Services:** port/service discovery proportionate to scope and rate limits. TCP and, when justified, UDP; IPv6 where present. Banner plus negotiated behavior, not banner alone. Management planes (SSH, RDP, DB, queues, orchestration, monitoring) get priority — they are crown-jewel doors. Depth: [systems and protocols](systems-protocols.md), [network and infrastructure](network-infra.md).
- **Web content:** crawl normally first (every link, form, script, redirect as a real user, each role). Then derived discovery: wordlists built from observed names, JS routes, OpenAPI paths, and naming patterns. Generic lists last, small before large, with the catch-all classifier applied to every response.
- **Parameters:** mine from JS, docs, observed requests, error oracles, and framework conventions. Hidden parameters (`debug`, `admin`, `tenant`, `callback`, `format`, `v`, role/ownership fields) are found by fuzzing names against a known-good request and watching for behavior change — one parameter at a time, with a control.
- **APIs:** locate OpenAPI/Swagger, GraphQL, gRPC reflection, WSDL, and version prefixes (`/v1`, `/v2`, `/api`, mobile/internal variants). A schema is a complete surface list — reconcile it against deployed behavior in both directions.

## JavaScript and client mining (highest yield per minute)

Modern apps ship their attack surface to the browser. Process every bundle, chunk, and source map the app loads, including lazy chunks:

- Extract routes, API base URLs, endpoint templates, parameter names, feature flags, role checks done client-side, and environment names (staging hosts hiding in production bundles).
- Grep for interesting strings — but classify each hit: public keys and client IDs are normal; private keys, service tokens, and signed-URL generators are leads. A string is a hypothesis until reachability and privilege are tested.
- Map source-to-sink flows for DOM XSS, postMessage handlers, redirects, and dynamic code loading. Client-side-only "authorization" (`if (user.isAdmin)`) marks a server operation to test directly.
- Download historical bundles from archives when current ones look thin; retired endpoints often still route.

Mobile and desktop clients extend this further: [mobile and clients](mobile-client.md). Treat every client-called endpoint as a web surface and test it with [web and API](web-api.md).

## Identity and data surface discovery

Surfaces are not only URLs. Enumerate:

- **Identities:** roles, tenants, service accounts, API key types, support/admin impersonation, invitation and recovery flows. Each identity multiplies every operation surface.
- **Objects and states:** object types, lifecycle states (draft, pending, approved, archived, deleted-but-restorable), import/export/restore paths. Authorization bugs hide in state transitions and bulk/async variants.
- **Channels:** UI, REST, GraphQL, gRPC, WebSocket, webhook, email ingestion, file import, background jobs, CLI, SDK. The same operation through a different channel often has different enforcement.
- **Environments:** production, staging, dev, old versions, regional deployments, feature-flag variants. Test what is in scope; record the rest as gaps.

## Functional sibling hosts and surface shape

Many programs list `www.X` while signup, login, account management, or the application API lives on `app.X`, `id.X`, `auth.X`, `account.X`, `login.X`, or `api.X`. A first-party sibling directly used by the listed application is part of the same target surface — following that flow is normal user behavior. Record each sibling with role and flow evidence (exact listed-target URL and redirect/link/form evidence) and include its hostname in the canonical scope host list. Passive DNS discovery or a suggestive hostname is not enough; third-party identity providers, captcha, analytics, CDN, support SaaS, and payment processors remain external. A program rule explicitly excluding the sibling wins; generic scope wording that names `www.X` does not exclude a directly linked first-party `account.X`, `auth.X`, or `api.X`.

Classify the target's surface shape during recon — it changes how hard the unauthenticated lane is worth pushing later: `crypto-web3` and `mobile-first` (lean in; most no-account criticals come from these shapes), `saas-b2b` and `consumer-b2c` (work the list but expect thin; value sits behind login), `infrastructure` and `mixed` (judge from the endpoint catalog, not the label).

## Operation ledger, threat model and API contracts

Recon produces candidate surfaces, not findings. Record them so later phases can route and dedupe them:

- **Operation candidates:** one record per discovered operation with method, URL, source (browser, mitm, JS, source map, route manifest, API contract, mobile handoff), operation name, auth hint, object refs, sinks, stateful flag, priority, and the bug classes it could support. Candidates are hypotheses for testing, not proof an endpoint or vulnerability exists.
- **Threat model:** record observed versus inferred trust boundaries, attacker starting state, and identities; amend with evidence when a later phase proves an inference wrong. It is a hypothesis and coordination record, not scope authority.
- **API contract import:** supplied or observed OpenAPI/Swagger/Postman contracts are auditable discovery sources. Import only in-scope hosts; never infer a base URL from an out-of-scope server declaration; imported operations remain hypotheses for normal testing.
- **Auth surface:** registration URL and method, login URL and method, verification method, captcha provider, anti-bot vendor, roles/tiers, recommended account count, auth sibling host — the access phase consumes these directly.
- **Host priority tiers:** rank operational hosts by auth/account/API/admin/billing role and observed surface; a Tier 1 host with untested shapes is the highest-value follow-up to hand forward.
- **Limitations:** record what was not covered and why; use UNKNOWN for unresolved fields rather than guessing.

## Fast triage: the first minutes on a new target

Before the full pipeline, run a fast pass and score the target honestly; triage classifies and ranks candidates, it does not send vulnerability probes. Kill signals for depth (record and move on, do not burn hours): only static/marketing surface, no auth/API/user data, uniform edge blocks, empty template scans. Go signals: authenticated surface, APIs with object IDs, uploads, payments/identity flows, multiple roles/tenants, legacy or mobile companions. Classify the URL haul immediately by likely class (parameter names and path shapes suggest IDOR/injection/SSRF/redirect candidates) so hunting starts ranked, not alphabetical. Beware keyword-matching traps: a path containing `admin` or `internal` may be a soft-404 echo — the nonexistent-path control decides, not the name.

## Regression and continuous recon

On any return visit, diff before hunting: snapshot the surface (hosts, routes, statuses, stack fingerprints, flagged secrets) and compare with the last snapshot. Highest-signal diffs, in order: newly flagged secrets (verify immediately), status flips on known paths (403/401 → 200 means a gate regressed or a flag flipped — retest that exact path first), new hosts/routes (rank, then hunt), and stack drift (a new framework version imports its playbook). A zero-signal diff means the target has not moved — widen sources or change targets instead of re-running the full hunt. After a vendor patch for your reported bug, diff immediately: patches regress siblings.

## Prioritizing the haul

Discovery without triage drowns the engagement. Sort candidates by: authenticated/admin/management reach, money/identity/data impact, novelty (undocumented, legacy, client-only), and cheap testability. Test in that order. Align the order with what the program expects and pays for — accepted vulnerability classes, impact examples and severity taxonomy recorded in `scope.md` before testing — because in-scope is not automatically payable; put accepted classes and impact first while still sweeping every applicable class. Order strictly by severity potential: high-value classes (whatever is generally considered critical/high or high-impact for the target's domain and program, e.g., SQLi, XSS, SSTI, RCE, auth/object-control bypass, SSRF, deserialization, file read/write) first with maximum priority — every class gets the same maximum effort when its turn comes; obvious low-severity issues can be documented and queued, while low-severity leads that need heavy testing go in the surface ledger and are tested after the high-priority work. Low is never skipped — only ordered. Before testing any surface, read every applicable reference first. Keep the full list; "not yet" is a disposition, "deleted from the list" is not.

**Recon traps:** scanner-found "endpoints" that are catch-all echoes; out-of-scope lookalikes on shared infrastructure; staging data mistaken for production impact; rate-limit or WAF noise mistaken for absence. Each trap has the same cure: a paired control on an owned resource.

## Multi-host external estates

Before any packet to an IP, confirm ownership from the registry allocation of that exact address; before trusting a scanner's empty result, verify its completion trailer and cross-check parsed counts against its own summary; before publishing a negative from a shared edge, confirm the normal request is stable across repeats (varying baseline = pool drift, not parser safety). Dashboards and monitoring hosts are credential vaults worth probing at login time, and a version-scrubbed service can still date itself through offered crypto suites. Full field rules: [external estate lessons](external-estate.md).

## Recon saturation gate

No vulnerability testing starts until this checklist is complete for the in-scope target: every line done, not-applicable with reason, or blocked with prerequisite, and every discovered item recorded under `surfaces/` with type, source and status. Finding a new host, route, parameter, role or artifact is not a cue to test it — record it and keep mapping. When testing later reveals a new surface, reopen recon for that asset and finish its lines before probing it.

When the gate passes on a big or significant target — a flagship bug-bounty scope such as Meta or Microsoft, or any long surface list — the next artifact is `plan.md` in the target folder root: the comprehensive phase-wise testing plan covering every recorded surface and category, written before the first test. If the map is not complete enough to assign every surface to a phase, the gate has not passed.

## The nothing-skipped recon checklist

Recon fails by omission, not by error. Work this list per target and mark every line done, not-applicable with reason, or blocked with prerequisite. Do not start deep testing on a branch whose recon lines are still blank — you will test the wrong surface beautifully.

**Scope and seeds**

- [ ] Scope copied verbatim into `scope.md`; wildcard meaning, exclusions, rate limits, and prohibited techniques understood
- [ ] Every root domain, IP range, app ID, repo, and cloud account in scope listed as seeds
- [ ] Test accounts for every role/tenant the program allows; unauthenticated vantage always included

**Passive (do all before active)**

- [ ] Certificate Transparency queried for every root (subdomains, internal-looking names, origin candidates)
- [ ] Passive DNS history checked (old A/AAAA/CNAME, mail/VPN/dev names, pre-CDN origins)
- [ ] ASN/IP ownership and in-scope ranges identified; shared-hosting neighbors flagged out of scope
- [ ] Search-engine discovery (indexed panels, docs, APIs, files, errors) with scope-respecting queries
- [ ] Public code and docs mined (org repos, docs portals, changelogs, SDKs, support pages) for routes/versions/flags
- [ ] Archive/Wayback mined for retired routes, old JS, historical parameters
- [ ] App-store/package presence noted (mobile builds, release notes, support/API hosts)
- [ ] DNS records fully read: MX/SPF/DKIM/DMARC, TXT, SRV, CAA — mail and service hints extracted

**Host and service layer**

- [ ] Subdomains combined from at least two independent sources, resolved, and clustered by IP/certificate/content
- [ ] Catch-all/wildcard DNS behavior calibrated so wildcard noise is never mistaken for hosts
- [ ] Virtual hosts probed on in-scope IPs with in-scope hostnames
- [ ] Port/service scan sized to scope (TCP full where allowed; top UDP where justified; IPv6 where present)
- [ ] Every open service fingerprinted by negotiated behavior (handshake, auth offered, version evidence), not banner alone
- [ ] Management planes explicitly hunted: SSH, RDP, WinRM, databases, queues, caches, orchestration, backup, monitoring, hypervisor, network-device admin
- [ ] TLS posture per host: SANs (new subdomains hide here), versions, and expired/self-signed oddities as leads

**Web and application layer (per live web host)**

- [ ] Normal crawl as anonymous and as each role; every link, form, redirect, script, and error captured via proxy
- [ ] robots.txt, sitemap, well-known paths, security.txt read — as hints, never as scope or truth
- [ ] All JS (including lazy chunks and source maps) downloaded and mined: routes, API bases, params, flags, env hosts, sinks
- [ ] Source-leak sweep per host: `/.git` and config/backup artifacts, `.env`-class files, source maps reconstructing server/client source, spec documents (OpenAPI/Swagger per version), debug/build-info files, directory-listing artifacts (`.DS_Store`-class) — each leak classified (public-by-design vs secret-bearing) and secrets validated read-only before any claim
- [ ] Content discovery with derived wordlists first, calibrated against nonexistent-path fingerprints
- [ ] HTTP methods, content types, and API version prefixes tested per route family
- [ ] Auth surfaces mapped: login, SSO/OAuth/SAML entry points, registration, recovery, invitation, MFA, API keys/tokens
- [ ] File surfaces mapped: upload, import, export, download, archive, conversion, webhooks, callbacks
- [ ] WebSocket/SSE, GraphQL, gRPC, SOAP/WSDL endpoints located (client code and probing)
- [ ] Admin, support, debug, actuator/metrics/health, and legacy (.bak, old-version) paths checked with controls
- [ ] Exact stack fingerprint per host (server, framework, versions, build, libraries) recorded; current CVEs, advisories and fix diffs checked for that stack

**API layer**

- [ ] OpenAPI/Swagger/GraphQL schema obtained where exposed; schema reconciled with deployed behavior both ways
- [ ] Every operation listed with auth requirement observed, not documented
- [ ] Version matrix built (current, old, mobile, internal) and each version's enforcement sampled
- [ ] Objects, nested objects, bulk/export/search variants inventoried for the authorization matrix
- [ ] Hidden parameter discovery run against representative requests (names from JS/docs/framework conventions)
- [ ] Stack-specific bug research reviewed for the observed versions (vendor advisories, disclosed reports, recent technique writeups)

**Identity, cloud, and code layer**

- [ ] Roles/tenants/support impersonation paths inventoried; identity providers and federation entry points mapped
- [ ] Cloud footprints in scope enumerated (accounts/projects, storage, functions, registries, metadata reachability questions logged)
- [ ] Source/repos in scope inventoried with commit pins; CI workflows and deployment paths sketched
- [ ] Secrets-in-clients classification started (every key found labeled public-by-design vs capability to prove)

**Close-out**

- [ ] Every discovered item is in the ledger with a disposition or a next experiment — nothing lives only in tool output files
- [ ] Out-of-scope discoveries recorded and left untouched
- [ ] Recon gaps stated (sources unavailable, rate limits hit, vantages missing) so coverage claims stay honest

If a line cannot be checked, that is a finding about your recon, and it belongs in the report's limitations. Skipping silently is the only unforgivable recon sin.

## Feeding the loop

Every recon batch ends with ledger updates: new surfaces queued with their generator noted, duplicates merged by envelope, blocked items named with prerequisites. If recon produced nothing new for two full generator passes and the ledger is dispositioned, expansion is done for that branch. Until then, claiming "we tested everything" is false by construction.

**Recon never truly ends.** New findings reopen it: a subdomain in a JS bundle, an internal hostname in an error, a bucket name in a response header. Loop back, run the relevant checklist lines for the new asset, and only then test it. The hunters who find the career bugs are the ones still doing recon in week two.

## When blocked in recon: research the next step

Recon blocked usually means a source is missing, not that assets are. Subdomains thin: add an independent source family (certificates, passive DNS, search, archives, code) before brute force; each family finds assets the others miss. Hosts will not resolve or respond: check wildcard calibration, IPv6, and vantage (some assets answer only from specific networks or with specific SNI/Host). JS mining dry: fetch historical bundles and the mobile/desktop clients, which call APIs the web app retired. Parameters hidden: mine error oracles and framework conventions, and research the framework's parameter handling (mass-assignment fields, debug flags, format selectors) for the exact stack. Cloud/code assets unknown: research the org's public footprint (registries, docs, job posts, engineering blogs) for names and accounts. Log every unavailable source as a recon gap; the checklist is complete only when each line is done, justified, or blocked with its prerequisite.

**Asset-inventory and scan platforms.** When the engagement uses a distributed asset or scan platform (ScopeSentry-class), query by project and asset IDs rather than display names, count before paging, and treat platform results as recon leads to verify yourself. For a root domain, run breadth in two stages: subdomain collection first, then follow-up port, asset and vulnerability modules over the discovered subdomain store. Dispatching a root domain as one target makes one node run follow-up modules for every subdomain it finds, skewing coverage and load. Confirm ownership and scope for every discovered asset before testing it.

**Field kit (methods, not magic).** The public recon canon is tool-shaped for a reason: multi-source subdomain enumeration (Amass, Subfinder-class), resolution and live probing (dnsx/httpx-class), template scanning as hypothesis generation (Nuclei-class — every template hit still needs your paired control), content discovery (ffuf-class with derived lists), and continuous asset-graph thinking (BBOT/ProjectDiscovery-class pipelines). Run them as generators into the ledger, never as verdicts. Payload and technique references (PayloadsAllTheThings, HackTricks) shape probes; they do not replace understanding this target.

**Signature moves practitioners try early:** combine at least two subdomain sources and diff them (the diff is the value); read every TLS certificate's SAN list for hidden names; mine JS before directory brute force; calibrate the catch-all on minute one; check the Wayback Machine for the routes the app forgot; fingerprint the stack, then read that stack's specific playbook page instead of generic lists. For client-rendered apps, harvest every lazy chunk and mount the post-login shell with stubs before testing — method in [SPA and client recon](web-spa-recon.md); for multi-host external estates, apply the ownership, census and determinism rules in [external estate lessons](external-estate.md) before trusting any negative.

## Research shelf (open these when stuck)

- [OWASP Amass](https://github.com/owasp-amass/amass) and [ProjectDiscovery](https://github.com/projectdiscovery) (Subfinder, httpx, Nuclei, dnsx) — multi-source enumeration method; template hits are hypotheses.
- [BBOT](https://github.com/blacklanternsecurity/bbot) — continuous asset-discovery pipeline thinking.
- [HackTricks recon methodology](https://hacktricks.wiki/en/generic-methodologies-and-resources/pentesting-methodology.html) — asset discovery workflow.
- Certificate Transparency ([crt.sh](https://crt.sh/)), passive DNS, and archive sources directly — each family finds assets the others miss.
