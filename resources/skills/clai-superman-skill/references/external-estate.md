# External estate field lessons: ownership, censuses, dashboards, determinism

Use after the core and [recon and surface expansion](recon-surface.md) when the target is an external estate reached from the internet — multiple hosts, cloud edges, gateways and monitoring stacks — or when a result of that work will be published. Each lesson is a cue, an action and the mechanic that makes it necessary. It adds technique; the core's laws and [evidence and closure](evidence-reporting.md) still govern proof.

## Ownership and scope math

- **Any target IP before any packet.** Resolve ownership from the registry allocation (`whois` inetnum/netname) of that exact address, not from notes or DNS. Notes often carry wider ranges than reality and stale DNS can point into blocks the owner no longer holds. A stale record pointing elsewhere is itself a hygiene finding (record retirement), never a service-testing target.
- **"Full swing" still has an edge.** Aggressive authorization covers the assessed organization's own externals. Customer or tenant networks are a different principal with separate written permission; owner intelligence pointing at a client-side host sets priority, not access.
- **Shared farms and providers.** When a host belongs to a shared mail/hosting farm, CDN or ISP, stop at the boundary and record the governance observation instead of attacking the provider box to reach one tenant.

## Enumeration beats scanning

- **Range from allocation, not tickets.** With an ASN holding few indexed hosts, enumerate from the registry allocation of a known asset address; a whole owned /24 can hide in the tail of a miswritten /22.
- **CT history for the bare brand.** Query certificate history for the bare brand word across TLDs, not only known domains: certificate name sets unseal whole un-inventoried zones. If the large aggregator answers HTML to a script client, fall back to a second issuer API rather than debugging the parser.
- **Wildcard certificates hide from CT.** Subdomains covered by a wildcard never appear as individual issuances; only a DNS wordlist sweep over each zone variant finds them. "Not in CT" is not "not there".
- **Every response is a generator.** Grep headers (CSP `frame-ancestors`/`connect-src`, `Location`, error bodies) and JS bundles for FQDNs and absolute URLs, then resolve and probe in scope. Bundles bake in backends no inventory tracks.
- **Indexes go stale in both directions.** A passive internet-index service showing ports an earlier active scan recorded closed means the census must be re-verified actively before restating it as complete.

## Scanner-failure discipline

- **An empty sweep is a scanner failure until its output proves otherwise.** A SYN scan without privileges prints "requires root" and exits; piped through a filter that looks identical to "nothing found". Take addresses from inventories by regex, never by a guessed column index, and verify the completion trailer before publishing any fleet negative.
- **`--open` hides filtered states by design.** A census that matters runs once without it to separate closed from filtered.
- **Never trust a self-parsed zero.** Cross-check parsed counts against the scanner's own summary; a wrong port regex once read "0 open" on a run with 61 hits.

## Layer attribution and error classes

- **Diff the 404s, not the 200s.** Several 404 classes on one host expose the proxy stack (front proxy plain body, application page, container default page). Attribute every error page to the layer that produced it before believing anything about the service behind it.
- **Error pages reflect what the request did not contain.** A default page echoing the rewritten request path discloses internal deployment contexts from one unauthenticated request. Ask what the page reflects that you never sent.
- **A broken handler is an existence oracle.** When a path serves raw source for existing files and a catch-all shell for everything else, the status/content-type matrix is a directory listing; run small existence batteries on the handler's own terms.
- **Misconfiguration noise is real findings.** `Location` headers leaking internal orchestration hostnames, error pages echoing internal URLs, pre-production hosts answering without public DNS — file them, with their limit.

## Dashboards and monitoring as credential vaults

- **Dashboard hosts first.** On an in-scope Grafana/Kibana-class host, fetch the login page and its boot-config JSON unauthenticated. Older Grafana serializes the datasource configuration — per-datasource passwords, internal connection strings, usernames — into the login page. That is a credential disclosure finding; validate any recovered secret read-only at most, or disclose without exercising it.
- **Datasource proxy routes can forward unauthenticated callers** to the backing store. An internet dashboard becomes an internet read path into production analytics. PII proof discipline: cluster health plus index names only — never read a document, never write — and record the restraint in the report.
- **A login hint or hardcoded pair in shipped JS is a finding whether or not it works** (pairs get reused across environments). Disclose; do not exercise it.

## Protocol fingerprints that replace clean version banners

- **MySQL/MariaDB: a greeting starting `0xFF` is not a greeting.** An ERR packet before any username (host-gate 1130) means the grant table is the wall and credential spray from that vantage is structurally impossible; the server version never reaches you. Error text carrying your own reverse-resolved hostname proves the server resolves every connector — hostname-pattern grants are only as strong as PTR control. Report the policy-wrong port and the free oracle, not an auth path.
- **Scrubbed banners confess through crypto.** Version-hidden SSH/FTP daemons still date themselves through offered algorithms; an estate-unique hidden node with pre-2015 suites is a ticket on its own.
- **A port that accepts then speaks nothing** is a forward to a dead upstream or an allow-listed service: unattributable externally, still an owner row.
- **Source disclosure upgrades design flaws for free.** A raw-served shim revealed both an internal service contract and an identity-by-header pattern; the leak and the design are two findings.

## Determinism before any desync or noise-sensitive claim

- **Self-prove the baseline first.** Send the identical clean request three times. If the response varies, the verdict for that path is pool/config drift (publish that as its own finding) and smuggling is inconclusive — never "negative".
- **A desync signal is provisional until a determinism retest** on the same connection pattern (at least 10 probe repeats plus 5 clean controls). A canary anomaly whose clean control also flips is load-balancer drift, not request parsing; correct claims downward when the retest fails and propagate the correction to every artifact that carried the old headline. For the safe-shape and gateway-deny negatives that close a shape without a verdict, see [edge and WAF](edge-waf.md#determinism-and-framing-retest).

## Credential discipline

- **Targeted identities and owner-sanctioned patterns only.** Stop at the first authentication with one read-only proof and log "authorized by owner" beside the evidence. Never lock real users out.
- **Lockout probe before any login battery.** A daemon can blackhole handshakes after N connections while never locking accounts — a fast matrix dying at the Nth attempt proved a defense, not a harness failure. Measure the ban window and state it.
- **Uniform auth errors yield to a crash differential** — the single account returning 500 exists — validated with random controls on the same domain.

## Verdict vocabulary and honesty mechanics

Use exactly four verdicts when a claim cannot be proven or disproven: **PROVEN**, **PRESUMED**, **UNREACHABLE**, **NOT FOUND**. They are not synonyms for "not vulnerable": a clean exploit test on an unguarded, still-exposed thing is "not vulnerable but open" and stays high because it is exploitable without an exploit.

- **Restraint is logged and categorized at write time:** *impossible* (the control held — itself a finding) versus *held back* (proportionality or scope). A record that blurs them reads as overclaim or timidity.
- **Evidence manifests rebuild by overwrite, never append.** An append-inflated manifest claims more files than exist and under-attests the real ones. Verify by file-index integrity, not line count.
- **A detector hit is a hypothesis.** Triage scanner CVE lists for version-attribution noise, audit fetched PoCs, run negative controls against every oracle before believing a positive.

## Estates change during the window

- **Re-run configuration probes before publishing.** A coordinated change landing inside 24 hours is itself timeline evidence that the organization can push centrally.
- **New state is a timeline fact:** an address that starts serving mid-window, an edge migrating to a cloud absent from the owner's inventory, a hash-changed page proving maintenance.
- **Closure asks name the smallest internal artifact that would certify what external testing cannot** — one version command, one route table, one log window — not "please audit".

## End-of-wave writeback

Every test wave ends with the debrief lists recorded in the surface record and ledger (definition and reading rules in [operations](operations.md#a-lightweight-working-ledger)): what was falsified and on what evidence, what observable delta was seen, and which adjacent pivots remain. A wave that ends without this writeback leaves the next planner blind and re-runs its own tests.

**Field kit.** Registry and passive-index queries, certificate-history and DNS history sources, a scanner whose completion trailer you actually read, paired-connection probes for determinism, and a manifest verifier that recomputes hashes rather than counting lines.
