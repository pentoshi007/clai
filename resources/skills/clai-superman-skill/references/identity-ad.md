# Identity, Active Directory and enterprise trust

Use for AD DS, Windows domains, hybrid identity, IdPs and federated SaaS. Separate exposure, effective permissions and demonstrated escalation. Technique prerequisites change with server updates and policy; consult current Microsoft/vendor documentation rather than assuming an old exploit still works. This guide covers the modern AD attack surface (ESC1–16-era AD CS, delegation abuse, coercion/relay, ticket attacks, hybrid sync) at the level an elite operator plans with: graph first, validate edges, prove minimally, clean up completely.

## Build the identity and trust graph

Record domains/forests/tenants, principals and groups, nested membership, delegation, trust directions, management tiers, enrollment authorities, sync/federation paths, service identities and administrative interfaces. Label edges by who controls what, from which host, using which authentication protocol. Include local versus domain privileges and SaaS control versus data-plane permissions.

Establish the current principal, logon type, token/group membership, network vantage, authentication method, domain policy and relevant builds. Clock skew, name resolution, SPNs, proxy behavior and SMB/LDAP negotiation can invalidate a test before it touches the target mechanism. Preserve that distinction.

An attack-graph edge is a candidate permission relationship, not an executed path. Validate important edges against effective permissions, deny entries, inheritance, object protection, network reachability and current server behavior. Do not assume every diagrammed shortest path is feasible. Graph tools (BloodHound-class collectors) propose; effective-permission checks dispose.

## Approach: from any foothold to a proven path

1. **Enumerate quietly and completely first.** Domains, trusts, DCs, CA infrastructure, users/groups with SPNs, privileged group membership and nesting, GPO links, delegation flags, certificate templates, sync servers, federation settings. Prefer directory reads over authentications; minimize logon noise.
2. **Find the cheapest privilege edges.** Writable objects, group ownership, delegation, enrollment rights, relay-compatible services. Rank by steps-to-impact and stealth/cost.
3. **Validate one edge at a time** with the discriminating tests below. No edge is real until its prerequisites (protocol protections, patch level, reachability) are measured.
4. **Prove the minimum.** Lowest-impact demonstration that the path yields the claimed privilege (controlled object, test principal). Full domain-secret extraction is rarely needed to prove a path exists.
5. **Variant sweep.** One writable template/GPO/delegation pattern usually has siblings. Check the family before reporting.

## High-value families

| Observed capability | Hypothesis | Discriminating validation |
| --- | --- | --- |
| Low-privileged authenticated domain identity | Excessive directory/object ACLs, group ownership, writable GPO or service configuration | Resolve inherited/effective rights and object scope; use a controlled reversible object change only when allowed |
| Kerberos service accounts/delegation | Weak service credential protection, constrained/unconstrained/resource-based delegation, incorrect SPN/trust binding | Verify exact principal, flags, service reachability and policy; bounded approved ticket/credential handling, not indiscriminate collection |
| NTLM-capable services | Relay/coercion prerequisites, missing signing/channel binding/EPA | Identify a compatible source/destination and actual enforcement; TLS alone does not prove binding; don't coerce arbitrary users |
| AD CS enrollment/control | Subject/SAN control, template ACLs, agent/signing/EKU misuse, enrollment endpoint relay | Trace requester -> template/CA permissions -> issuance -> mapping -> accepted identity; certificate issuance alone is not domain takeover |
| Local foothold | Privileged service/task/autorun paths, weak ACLs, credential exposure, token boundary mistakes | Show a lower-privilege principal can influence a privileged execution or access path; admin inspecting admin secrets is not escalation |
| Hybrid identity/sync/federation | Sync account rights, app consent, federation key/control, cross-tenant trust | Establish which authority can mint/accept identities and the exact tenant/resource boundary |
| SaaS support/admin interfaces | Delegated admin, role switching, invitation and recovery bypasses | Test principal/tenant/resource binding and revocation with controlled accounts |

## SaaS identity planes: Entra ID / M365 and Okta

Cloud IdPs are identity planes of their own — test them with the same graph discipline, plus their own oracles.

**Entra ID / M365.** Discover tenants per owned domain first (domains may live in separate tenants with separate policies; managed vs federated changes the attack). Error-code differentials are the enumeration and validity oracle: distinguish user-not-found, bad-password (user exists), locked, and the family of "password valid but blocked" outcomes (Conditional Access, MFA required, device-state required) — a blocked-but-valid credential is a confirmed-valid finding; document it and stop, do not keep spraying. Hardened endpoints return uniform responses; where a differential survives (e.g. personal-site provisioning checks), verify it still works before relying on it and record false-negative limits. **Lockout math is the discipline:** know the threshold/window, keep attempts per user far below it across all flows combined (counters are shared), track attempts in a state file, and treat unexpected lockouts as possible evidence of someone else's active attack — pause and report, never push through. Conditional Access bypass claims need the exact policy gap (legacy protocol, excluded app/location, device-state path) demonstrated with a test account, not inferred from policy text.

**Okta (and peer IdPs).** Tenant discovery includes dev/preview/orphan tenants, which are softer and sometimes federated onward. Map the trust edges around the IdP — support processes, help-desk verification, inbound federation, agent/sync servers, and session-cookie binding — because real compromises hit those edges more than IdP product code. Password spraying follows the same lockout discipline; push-factor fatigue is social engineering and only in scope when explicitly agreed. Post-compromise, an IdP admin or minting capability is federation-wide impersonation: prove with one controlled assertion/token for a test principal, and map blast radius (every federated app) in the report.

**SharePoint/M365 data plane** reached through these identities follows [enterprise appliances](enterprise-appliances.md) (SharePoint) and the authorization matrix in [web and API](web-api.md).

## Kerberos depth

- **Roasting surfaces:** SPN-bearing accounts with weak service passwords (Kerberoasting — any authenticated user can request service tickets; yield depends on password strength and encryption type), accounts without pre-authentication (AS-REP roasting), and newer roast variants as tooling/research evolves. Prove with the agreed credential-handling rules; a captured ticket is a candidate secret, crack/usage follows scope.
- **Delegation:** unconstrained (credential material arrives at the service), constrained (S4U scope), resource-based (object-configured, frequently writable by object owners/creators — a classic escalation edge). For each, verify which principals can delegate, to which services, with protocol transition or not, and demonstrate the bounded impersonation the objective needs.
- **Ticket forgery families** (golden/silver and modern diamond/sapphire-class tickets): require specific key material and detection-aware construction; treat as post-compromise proof techniques under explicit authorization, with lifetime/attribute choices documented for detection teams.
- **Managed accounts:** gMSA/dMSA password-access edges (who can read managed password attributes) and migration/downgrade paths on current server versions — verify exact build and patch state; recent dMSA abuse research (BadSuccessor-class, CVE-2025-53779) makes "new server" an assumption to test, not trust.
- **Shadow credentials** (`msDS-KeyCredentialLink` write → certificate/key-based auth as the victim): a write primitive on a user/computer object becomes authentication; validate who holds that write and prove with a test principal.

## Coercion and relay

Relay works only when source authentication can be triggered and the destination accepts it without channel binding. Map: coercion primitives (printer/RPC/WebDAV-class triggers) → relay destinations (LDAP/S, SMB, MSSQL, AD CS web enrollment, HTTP services) → protections actually enforced (SMB signing, LDAP signing/channel binding, EPA, TLS client-cert mapping). HTTP enrollment relay (ESC8-class) remains a top domain path when EPA is absent. Rules: coerce only agreed principals/machines; record every relayed action; a relay that lands but cannot act (signing enforced) is a refuted edge, not a near-miss finding. Kerberos relay and reflection variants evolve quickly — verify current technique applicability against the exact builds instead of replaying last year's chain.

## AD CS depth (ESC families, verified per deployment)

Certificate abuse is the highest-yield modern AD family. Do not memorize ESC numbers as spells; test the underlying questions: Who can enroll? Who can control subject/SAN? Which EKU and signing rights result? Who approves? How does the issued cert map back to an identity, and will a real service accept it?

- **Template control:** enrollee-supplied subject, client-auth EKU, low-privilege enrollment, weak approval/manager requirements, overly permissive template ACLs (write/ownership → edit the template itself).
- **CA control:** CA permissions, certificate manager rights, signing of arbitrary requests, policy module behaviors, NTLM/EPA posture of enrollment endpoints (web enrollment, CES/CEP, RPC).
- **Mapping strength:** how DCs/services map certificates to accounts (strong vs weak mapping enforcement after Microsoft hardening updates), SAN/UPN binding, and whether a cert for one identity authenticates as another.
- **Proof chain:** requester → template/CA decision → issuance → logon/authentication as the target identity on a real service. Anything shorter (issuance alone) is an observation.

## Authentication is a stateful protocol

For Kerberos, NTLM, LDAP, SMB, WinRM, RDP and HTTP negotiate the actual protocol and protections. A service banner or policy's intended default is not proof of enforcement. Test downgrade/fallback only within the agreed method; distinguish credential rejection, unavailable service and transport failure.

For certificate services evaluate template permissions, enrollment/approval requirements, purpose restrictions, authorized signatures, certificate-to-account mapping, endpoint protection and patch-level behavior together. ESC names are research labels that evolve: verify the specific current prerequisites rather than treating every certificate template as vulnerable.

For federation evaluate signature validation, issuer/audience/resource binding, destination/recipient, freshness/replay, key rollover, claim transformation and token exchange. Distinguish identity provider guarantees from the application's authorization. A valid identity token for one audience need not authorize another service. Also test: sync-engine credentials and rights (the sync account that can mint cloud identities), federation signing-key custody, app-consent and service-principal grants (illicit consent with test accounts only), pass-through vs federated auth downgrade paths, and MFA claims trusted from the IdP versus enforced by the app.

## Credentials: a capability, not a collection objective

Use secure credential references; never paste hashes, tickets, passwords, certificates or recovery material into ordinary prompts and logs. Discovering a secret does not authorize using it on unrelated services. Identify owner, scope, lifetime and rotation needs without exposing the value.

Establish lockout/MFA/rate limits before any credential testing. Password spraying, ticket requests, coercion, credential dumping, replication, persistence and account changes have operational consequences; do them only when needed for the authorized objective and allowed impact. Prefer a test principal or minimal capability proof over extracting the domain's secrets. Where spraying/guessing is in scope: one or two passwords across many users beats many passwords against one user (lockout math), sourced from org-specific terms; observe lockout counters directly.

A successful low-privilege login establishes only that login. "Domain admin" requires verified effective privilege under that identity; membership-like strings and graph predictions are not enough. If a benign proof satisfies the objective, further collection adds risk without evidence value.

## Chain reasoning

Example candidate chain: writable group edge -> enrollment right -> certificate issuance -> accepted elevated identity. For each edge record prerequisite, supporting evidence, negative control, impact and cleanup. Validate current protections between edges. Don't report the final privilege if only the first permission was observed.

After a confirmed root cause, examine the policy/permission family: equivalent templates, delegated OU trees, nested groups, sibling applications, service accounts and trust relationships. Reconcile identities and management planes left untested instead of declaring the whole directory assessed from a single foothold.

## Detection and cleanup

For emulation, agree whether the goal is path feasibility, prevention, telemetry generation or alert/response validation. Record principal, host, time, source, technique and expected telemetry; use [security operations](security-operations.md) for the detection pipeline. An alert means neither blocked execution nor successful containment.

Track every created account, certificate, group/ACL/policy modification, task, service, process, ticket and test artifact. Revoke or remove only engagement-created state using an agreed cleanup procedure; don't erase audit trails. Retest original and alternate paths after remediation with the same principal and build context.

## When blocked in AD: research the next step

AD stalls are usually prerequisite stalls. Name the missing prerequisite (signing enforced? EPA? template ACL unknown? build patched?) and research that exact fact: Microsoft hardening guidance and update notes for the feature (certificate mapping strength, dMSA behavior after CVE-2025-53779 — on Server 2025 domains this is now a build-level question, so collect the build), SpecterOps-class AD CS research for template/CA questions (ESC families now catalogued through ESC16, including CA-level overrides — verify per deployment), and current tooling docs (Certipy/NetExec/BloodHound-class collectors document prerequisites per technique). Kerberos and relay variants evolve yearly, including Kerberos relay and reflection research — check current applicability to your exact builds instead of replaying last year's chain. If collection is noisy, switch to offline analysis of an already-collected graph/snapshot and return with one validated edge rather than more live queries.

**Field kit.** Graph collection and analysis (BloodHound/SharpHound-class, including Entra/Azure collectors) proposes paths; AD CS tooling (Certipy-class) enumerates templates and prerequisites; network execution frameworks (NetExec, Impacket-class examples) validate edges at scale; credential and coercion tooling (Kerbrute, Responder/mitm6, Coercer, relay tooling) is used only inside agreed credential-handling rules. Every tool edge still needs effective-permission and protection validation on the live build.

**Signature moves practitioners try early:** anonymous/null LDAP and DNS enumeration before any login; SPN inventory then targeted Kerberoasting of the weakest service accounts; AS-REP check on pre-auth-disabled users; BloodHound shortest-path review sorted by steps, then manual effective-ACL validation of the first edge; certificate template listing sorted by low-privilege enrollment; share hunting (Snaffler-class) for credentials in files; password spraying done as few-passwords/many-users within lockout math. Each move ends in validation, not collection.

## Research shelf (open these when stuck)

- [SpecterOps blog](https://posts.specterops.io/) — AD CS, delegation, and graph research from the source.
- [Certipy](https://github.com/ly4k/Certipy) and [BloodHound](https://github.com/SpecterOps/BloodHound) — ESC catalog through current versions and graph method.
- [HackTricks AD methodology](https://hacktricks.wiki/en/windows-hardening/active-directory-methodology/index.html) — per-technique prerequisites.
- [Microsoft Learn security docs](https://learn.microsoft.com/en-us/windows-server/identity/identity-and-access) — hardening state, mapping enforcement, and update behavior for your exact build.
