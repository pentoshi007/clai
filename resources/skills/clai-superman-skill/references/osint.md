# OSINT and external footprinting

Use for open-source intelligence that feeds an authorized assessment: organization footprint, people/identity fabric, breach correlation, and public exposure that [recon and surface expansion](recon-surface.md) then verifies against live targets. OSINT produces leads with confidence labels, never findings. Every lead that matters gets a live, in-scope verification step before it enters the ledger as a surface.

## Posture and confidence

- Work only from sources you may lawfully access for this engagement; no pretexting, no credential use from breach data beyond what scope explicitly allows, no contact with individuals unless the engagement includes social engineering.
- Label every item: **observed** (seen in a primary public source), **corroborated** (two independent sources), or **inferred** (your deduction — name the reasoning). Cite source and date; public data rots fast.
- Keep people data minimal and purpose-bound: names/roles/emails only where they serve the assessment (identity fabric, spray-list construction under agreed rules). Never collect personal data with no assessment use.

## Organization footprint

- **Corporate structure:** parent/subsidiaries/brands (multi-brand groups hide assets under sibling names), domains per brand, acquisitions (inherited infrastructure is the softest), and divested assets that still carry the brand (scope traps — verify ownership before testing).
- **Asset graph discipline:** maintain one graph — domains → hosts → services → identities → vendors — and update it as recon verifies nodes. Dangling edges (CNAMEs to nowhere, certs for forgotten names) are takeover and shadow-IT leads ([recon and surface expansion](recon-surface.md)).
- **Vendor and SaaS fabric:** IdP (Entra/Okta/Google), mail, CRM, support desk, CI, cloud providers, and status-page vendors fingerprint the stack and the federation edges that [identity and AD](identity-ad.md) tests. Job posts and engineering blogs corroborate stack choices; treat them as color until a live fingerprint confirms.
- **Public code and documents:** org repos (routes, internal package names, leaked config history), docs sites, Postman/public API workspaces, published SBOMs, and mobile listings. Internal package names feed dependency-confusion checks in [code and supply chain](code-supply-chain.md); leaked secrets feed read-only validation in [cloud and platforms](cloud-platform.md) — possession is not impact until validated.

## Identity fabric

Map how identities are shaped before any credential testing: email/UPN formats, tenant discovery (which domains share a tenant, managed vs federated), IdP endpoints and self-service features, and public directory exposure (professional networks, conference bios, code commits). Enumeration oracles and spray discipline live in [identity and AD](identity-ad.md) — OSINT builds the list; it never validates passwords. Breach-corpus correlation (which addresses appear, in which breaches) prioritizes lists where scope allows its use; never attempt breached passwords without explicit authorization and lockout math.

## Exposure mining

- **Search engines and archives:** indexed admin panels, docs, error pages, exposed files; historical snapshots for removed routes and old JS ([recon and surface expansion](recon-surface.md) historical axis).
- **Certificate and DNS history:** forgotten hosts, internal names on public certs, origin candidates behind CDNs ([edge and WAF](edge-waf.md)).
- **Secret-pattern scanning of public artifacts:** JS bundles, repos, and app packages scanned with a broad secret-pattern catalog (cloud keys, tokens, private keys). Classify by privilege and validate read-only; example/placeholder keys are the common false positive — verified-only filtering before any claim.
- **Sector surfaces:** healthcare, finance, and industrial targets expose sector protocols and directories (imaging, payment messaging, building/industrial gateways). Fingerprint passively; active protocol testing belongs to [wireless, IoT and OT](wireless-iot-ot.md)/[systems and protocols](systems-protocols.md) under their safety rules.

## Deep-dive methods (per surface)

- **Identity fabric mapping:** chart IdP tenants, federation trusts, self-service portals, and admin planes per brand; the map decides where [identity and AD](identity-ad.md) tests first.
- **API and auth mapping from public artifacts:** docs, public workspaces/collections, SDKs, and changelogs reveal operations, auth schemes, and deprecated versions before any live request — reconcile against deployed behavior in [recon and surface expansion](recon-surface.md).
- **JavaScript deep analysis:** bundles and source maps yield routes, feature flags, internal hostnames, and secret-shaped strings; extracted source is read for auth logic and hidden operations, not just grepped.
- **Mobile and cloud pivots:** store listings and app packages expose API hosts and cloud configs ([mobile and clients](mobile-client.md)); bucket/registry naming permutations and public storage indexes expose storage footprints ([cloud and platforms](cloud-platform.md)). Claim nothing from naming alone — verify live and in scope.
- **People and breach correlation:** role holders, email formats, and breach presence prioritize identity testing; handle under the posture rules above and never as standalone findings.

## Scoring and handoff

Score candidate endpoints/hosts by interest (unauthenticated state change, schema/spec leak, sensitive keywords, exposed data stores, management planes) and hand the ranked list to recon for live verification. A high score is a testing priority, not a severity. Record dead ends with reasons so the next operator does not re-mine them.

## False-positive killers

- Search-index and archive content may be stale, third-party, or honeypots — verify live and in scope.
- Breach presence proves an address existed, not that a password is current.
- A secret-shaped string is not a credential until a read-only validation authenticates it.
- Subsidiary/brand assets are out of scope until ownership and program scope both say otherwise.

## When blocked

Change source families (certs ↔ DNS history ↔ code ↔ stores ↔ job/vendor data) before concluding the footprint is small; each family finds assets the others miss. If a lead cannot be verified within scope, park it labeled inferred with the verification that would settle it.

**Field kit.** Passive DNS/CT aggregators, code/search dorking, secret scanners with verified-only triage, and tenant/IdP discovery tooling. Output is always a cited, confidence-labeled lead list feeding the ledger — never a report of vulnerabilities.
