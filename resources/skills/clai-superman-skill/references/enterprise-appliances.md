# Enterprise appliances: VPN gateways, vCenter, SharePoint

Use when the perimeter exposes a named enterprise appliance: SSL VPN gateways, VMware management planes, or SharePoint farms. These are the most common initial-access points in modern intrusions, and they reward version truth over payload volume. Parent methods: [network and infrastructure](network-infra.md), [identity and AD](identity-ad.md), [stack playbooks](web-stacks.md). Fingerprint the vendor and exact build first; every CVE claim needs build applicability plus a reachable-path proof ([triage](triage.md)).

## SSL VPN and remote-access gateways

Fingerprint by paths, cookies, and page artifacts (Cisco AnyConnect, Fortinet, Citrix NetScaler/Gateway, Palo Alto GlobalProtect, Ivanti/Pulse, SonicWall, F5 APM each have distinctive login paths and session cookies). Derive version from build artifacts, JS paths, and version endpoints — modern appliances hide banners deliberately.

- **CVE discipline:** pre-auth traversal/file-read/RCE issues recur on these appliances in waves. Detection probes first (endpoint exists vs removed vs auth-required distinguishes vulnerable from patched on several known issues); execution only with explicit sign-off. A template hit is a hypothesis — confirm with the vendor advisory's exact affected builds.
- **Auth surface:** SAML SP/IdP misconfiguration on the gateway, group/tunnel-group enumeration, AAA backend identification (local vs LDAP vs RADIUS changes credential-attack math), and MFA parity between portal and direct protocol paths ([network and infrastructure](network-infra.md)).
- **Default credentials:** test sparingly, if at all — lockout risk on production gateways is real. One or two vendor-default pairs on lab/staging only, within agreed limits.
- **Config disclosure paths:** translation/config endpoints and file-read primitives that leak portal configuration or local users — prove with the least sensitive file, and treat recovered credentials under secure-reference handling.
- **Skip disruptive checks:** handshake-exhaustion and DoS-class CVEs are out unless explicitly scoped.

## VMware vCenter and Workspace ONE

Triggers: `/ui`, `/websso/`, `/sdk`, `/mob`, VMware cert SANs, Workspace ONE `/SAAS` paths, Aria/vRealize paths.

1. **Version truth:** build-info endpoints, UI build strings, REST API version, and cert metadata map to exact patch level. Map build → advisory before any probe.
2. **Probe, don't execute:** for the recurring pre-auth upload/RCE/SSTI issues, endpoint-existence responses (method-not-allowed vs not-found vs auth-required) separate vulnerable from patched. Execution probes only with explicit RCE sign-off, using a unique canary plus baseline body-diff so a coincidental error page cannot fake command output.
3. **SSO surface:** SSO admin/metadata endpoints disclose identity configuration; vmdir/LDAP enumeration and Managed Object Browser exposure are post-auth or misconfiguration findings — prove the data returned, not the endpoint's existence.
4. **Default credentials** on lab/staging appliances only, sparingly, with lockout awareness.
5. **Boundary:** internet-exposed management planes are the scope; internal-only vCenter reached post-foothold belongs to [identity and AD](identity-ad.md)/[red team](red-team.md), not external appliance testing.

## SharePoint farms

SharePoint inherits [ASP.NET](web-stacks.md) and adds farm-specific surface. Work anonymously first, then authenticated if credentials are provided.

- **Anonymous digests and layout pages:** anonymously issued request digests plus state-changing layout pages (ToolPane-class) with signed-only ViewState compose the known critical precondition chain on end-of-life farms. Prove the preconditions (anonymous digest issuance, page reachability, ViewState flags) — do not deliver deserialization payloads to prove what the preconditions already establish, and do not under-rate an end-of-life farm because a key is not yet recovered: in the known chain the key is loot from the first exploit, not a gate in front of it.
- **Legacy SOAP services:** `Authentication.asmx`-class endpoints may accept native forms credentials with no rate limiting beside a hardened branded login — the legacy-entrance pattern from [authentication and session](web-auth-session.md). Bounded attempts on test accounts only.
- **NTLM topology disclosure:** anonymous Type-1 messages answered with Type-2 challenges leak NetBIOS/DNS domain, forest, and computer names. Default installer hostnames signal low-maturity provisioning. Rate as disclosure that accelerates credential attacks (it supplies the UPN format), chained — not as compromise. Intranet-only intentional NTLM is not a finding.
- **SafeControl/class enumeration:** dialog pages that distinguish "type exists but not allowed" from "type not found" enumerate reachable classes — recon for deserialization chains, not a finding alone.
- **False friend — `download.aspx`:** this is an internal path resolver, not an outbound fetcher. Error messages echoing your URL are formatting, not SSRF; the extension blocklist is policy, not a file-existence oracle. Callback-confirm before claiming anything ([server-side](web-server-side.md)).
- **Custom branding trees:** customer modules under `/_layouts/15/<Customer>/` hide bespoke endpoints and JS with hardcoded routes — enumerate the tree, mine the JS, then apply the standard authorization matrix.
- **Authenticated surface:** list/user/file enumeration APIs, people pickers, search services, and workflow services each get object-authorization tests with two controlled accounts.

## NTLM information disclosure (any IIS/Windows service)

Where anonymous NTLM/Negotiate is offered, the Type-2 challenge's AV pairs disclose internal naming. Capture with a raw Type-1 probe, decode, and record: domain, forest, host naming pattern, and what credential format it implies. Mitigations are architectural (authenticated-only challenges, extended protection); there is no "bypass" — the leak is the finding, sized by exposure (internet vs intranet) and chain value.

## False-positive killers

- Version banner without build/patch-level confirmation is not CVE applicability.
- Endpoint-exists responses are detection, not exploitation — label them so.
- Error-page echoes are not fetches, reads, or execution; canary plus baseline-diff or retract.
- Management-plane reachability alone is exposure context; the finding is the demonstrated pre-auth capability or disclosure.

## When blocked

Vendor advisories and CISA KEV entries give exact affected builds and exploitation status — research the build you fingerprinted, not the product name. Appliance-specific paths blocked at a WAF move to [edge and WAF](edge-waf.md). Recovered credentials pivot to [identity and AD](identity-ad.md) validation, with lockout discipline.

**Field kit.** Fingerprint probes per vendor, template scanners strictly as hypothesis generators, canary-based execution confirmation, and raw-socket NTLM probing. Keep appliance work detection-first: these systems are fragile, logged, and usually production-critical.
