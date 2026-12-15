# Network and infrastructure

Use for network architecture assessments: segmentation, name and mail systems, remote access, firewalls, and the forgotten infrastructure services that quietly hold the keys. Host/service tradecraft lives in [systems and protocols](systems-protocols.md); edge/WAF in [edge and WAF](edge-waf.md). This guide is about the fabric between hosts.

## Model the fabric first

Draw segments and conduits: user LAN, server LAN, DMZ, management, backup, OT, cloud VPCs, VPN pools, Wi-Fi. For each boundary, record the enforcing device/policy and the evidence it is enforced (a diagram is a claim; a denied test packet from the right vantage is evidence). Note dual-homed hosts, jump servers, and shared services (DNS, NTP, AD, backup, monitoring) that bridge segments by design — bridges are where segmentation findings live.

## Segmentation testing method

1. Pick controlled endpoints (or agreed test hosts) in each segment pair that matters.
2. Test the denied direction and the allowed direction: service reachability, not just ICMP. Record exact port/protocol results per pair.
3. Probe the classic leaks: IPv6 enabled and routed where IPv4 policy was the only one written; management interfaces reachable from user segments; backup/monitoring agents accepting commands from broad sources; any-to-any rules hiding under "temporary" exceptions; cloud security groups drifting from the on-prem model.
4. Report per conduit: intended policy, observed policy, delta, proven capability gained. "Flat network" requires evidence of cross-segment service access, not a ping.

## DNS: infrastructure and oracle

- **Zone hygiene:** zone transfer attempts against in-scope servers, forgotten records (dev, vpn, mail, old apps) feeding [recon](recon-surface.md), dangling CNAMEs pointing at deprovisioned third-party services (subdomain takeover requires proving the target service lets you claim the name and that the record matters — a dangling record alone is an observation).
- **Resolver behavior:** internal resolvers answering external queries, split-horizon leaks (internal names resolvable outside), DNS rebinding relevance for SSRF validation ([web and API](web-api.md)), cache behavior where it affects security claims.
- **DNS as a channel:** TXT/record exfiltration is a post-compromise technique for [red team](red-team.md); for assessments, verify egress DNS is logged/filtered as claimed using controlled lookups.

## Mail infrastructure

Check SPF/DKIM/DMARC alignment for in-scope domains (spoofing of the client's own domain is an assessment finding with phishing relevance; spoofing anyone else is out of scope). Test open relay on in-scope servers with a controlled message, mail-server banner/version truth, and whether mail flow leaks internal hostnames/addresses. Weak DMARC (`p=none`) is a risk statement, not a compromise.

## Remote access and gateways

VPN, RDP gateways, SSH bastions, Citrix/virtual-desktop portals, and admin panels: version/build truth, MFA enforcement on every path (portal vs direct protocol often differ), account lockout and password-spraying posture with agreed limits, credential validity oracles (timing/error differences), and session controls. These are internet-facing crown jewels; test them with the care [identity and AD](identity-ad.md) prescribes for credential attacks. Default/legacy protocol paths (old TLS, fallback auth) get their own matrix rows.

## Firewalls and policy (tester view)

Where policy review is in scope, read rules for: shadowed and overly broad rules, management-plane exposure, logging gaps on deny vs allow, IPv6 parity, egress filtering reality (can a workload reach arbitrary internet? controlled callback proves it), and rule-base differences between HA pair members. Where only black-box testing is in scope, infer policy from multi-vantage probes and say so. A refused operation from your scope tooling is recorded as not run, never tunneled around.

## Infrastructure services that become findings

| Service | Elite questions |
| --- | --- |
| DHCP/DNS dynamic updates | Can an unauthenticated client register/update names and hijack resolution? |
| NTP/time | Unauthenticated control or spoofing relevance where Kerberos/certs depend on time |
| Printers/IoT gateways | Default creds, stored credentials, address-book harvest, firmware age — frequent soft underbelly |
| Backup systems | Agent trust (server pushes code to every host?), reachable restore of sensitive data, credential storage |
| Monitoring/management (SNMP, IPMI/iDRAC, hypervisor) | Community strings/defaults, management VLAN reachability, firmware versions with proven applicability |
| File transfer/legacy (FTP, TFTP, SMBv1, Telnet) | Anonymous access, cleartext credentials on the wire, write access enabling pivot |
| Directory-adjacent (LDAP anonymous bind) | What an unauthenticated query can enumerate (users, groups) feeding identity attacks |

Each row: prove with controlled data; presence of the service is not the finding, the crossed boundary is.

## IPv6, multicast, and the forgotten planes

Test IPv6 parity wherever dual-stack exists: firewall rules, monitoring, and auth often cover only IPv4. Link-local and multicast services (mDNS, LLMNR/NBT-NS where Windows identity is in scope — see [identity and AD](identity-ad.md) for poisoning ethics), rogue Router Advertisement relevance in lab contexts, and management protocols (SNMP, LLDP/CDP information value) round out the fabric picture. Wireless fabric: [wireless, IoT and OT](wireless-iot-ot.md).

## TLS, DNS, and mail findings: conservative calibration

These classes are chronically over-claimed. Rate by demonstrated effect:

- **Subdomain takeover** (dangling record + you claimed the resource and served a canary): high; critical when the host sits in OAuth redirect allowlists, SSO, or parent-domain cookie scope. A dangling record you have not claimed is an observation. Release claims per program rules after reporting.
- **Zone transfer / dynamic DNS updates** returning internal names or accepting your record: medium recon value, higher chained.
- **Mail spoofing:** weak DMARC alignment is a risk statement. The finding is a controlled spoof delivered to a real inbox (headers preserved), where program scope accepts it — many programs exclude mail-auth findings; check first.
- **mTLS/client-cert bypass** via edge-injected verify headers the edge fails to strip: high when spoofed headers reach authenticated-only functionality (prove privileged data/action, not a 200; a path that was never protected is no finding).
- **Missing HSTS, weak ciphers, missing CAA, header gaps:** hardening/info without a demonstrated downgrade/decrypt/issuance path. Do not file them as vulnerabilities on bounty programs; note them in an appendix for contracted work.

## Evidence and closure

Per segment pair and service, record vantage, protocol evidence, and the controlled capability demonstrated. List untested segments, vantages you lacked, and IPv6/management planes not covered. Network assessments fail honestly by naming the conduits never exercised — never by implying full segmentation from a single subnet's view.

## When blocked on the network: research the next step

Segmentation will not yield: change vantage before changing tools — most "blocked" network results are one missing vantage (a test host in the other segment, an IPv6 path, a VPN pool identity). Service fingerprinted but opaque: research the vendor's protocol and management documentation (default accounts, community strings, and API surfaces are documented more often than tested). Mail/DNS questions: query the live records and research the current anti-spoofing standards' alignment rules rather than trusting a checker score. Firewall behavior inconsistent: test per-protocol and per-address-family, check HA asymmetry, and log exact SYN/response behavior per pair; then research the platform's policy-evaluation order. Every unreachable conduit ends as a tested pair (allowed/denied with evidence) or a blocked disposition naming the missing vantage — never as silence.

**Signature moves practitioners try early:** read full DNS (MX/TXT/SRV/CAA) for forgotten services; probe IPv6 twins of every IPv4 finding; test the management VLAN from the user VLAN with one controlled packet class; check VPN portal and direct-protocol MFA parity; try zone transfer and dynamic-update acceptance; inventory printers, backup, and monitoring agents — the soft infrastructure decides many engagements.

## Research shelf (open these when stuck)

- [HackTricks network services](https://hacktricks.wiki/en/network-services-pentesting/index.html) — per-service checks and defaults.
- Vendor protocol and admin documentation for the exact device/service build (management defaults and API surfaces are documented more often than tested).
- [Nmap NSE documentation](https://nmap.org/nsedoc/) — safe discovery scripts and their exact behavior before you run them.
