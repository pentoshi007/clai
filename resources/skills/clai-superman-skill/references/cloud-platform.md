# Cloud, containers and multi-tenant platforms

Use when cloud infrastructure, control planes, managed services or orchestration are actually present. A provider name, private IP or metadata URL is not evidence of exploitable cloud access. Consult provider rules and current policy semantics for the observed service. Elite cloud work is identity work: enumerate effective permission, find the escalation edge, prove the minimum capability, and never confuse a scary policy document with a demonstrated path.

## Map authority before resources

Record provider/account/project/subscription/tenant, region, principal/session, trust policy, permission boundary, organizational guardrails, resource policy and network context. Separate an identity's listed grants from effective authorization and the credential's actual session context. Label production, test, third-party and provider-managed resources.

Map ingress -> workload -> identity -> privileged API -> data, plus deployment and secret-delivery paths. Include serverless triggers, queues, object events, build agents, registries, workload identity federation, management APIs and the logging plane. A read-only inventory can reveal a path; it does not authorize exercising all actions it describes.

**First question for any credential:** `who am I, exactly?` Caller identity (account, principal, role/session name, source), then effective permissions by evaluation, then trust relationships (who can assume/pass/impersonate this identity). Enumeration tools (ScoutSuite/Prowler/CloudFox-class) generate hypotheses; live policy evaluation and controlled calls dispose of them.

## Hypothesis families

| Boundary | Look for | Prove or reject with |
| --- | --- | --- |
| Identity -> role/service | Overbroad role trust, cross-account confused deputy, weak conditions, unintended role passing/impersonation | Exact caller/resource/context and effective policy evaluation; bounded identity/capability proof |
| Workload -> credential | Metadata/service token exposure, excessive workload identity, mounted credentials | Controlled workload path and identity evidence; separately validate downstream permission without collecting secrets unnecessarily |
| Storage -> tenant/public | Resource policy/ACL/signing mistakes, predictable shares, cross-tenant object access | Known canary object under controlled principals; public listing is distinct from object read/write |
| Kubernetes RBAC -> workload | Privileged verbs, impersonate/bind/escalate, workload creation, secret or exec access | Effective authorization plus admission policy and namespace context; dry-run when it accurately models the real check |
| Pod -> node/cluster | Dangerous capabilities, host mounts/namespaces, socket exposure, token reach | Exact runtime security context, reachable mount/socket and bounded effect; UID 0 in a container isn't host root |
| Network -> internal service | Security group/firewall/network policy/mesh gaps, DNS and egress ambiguity | Test both authorized and denied routes from the relevant origin; a declared NetworkPolicy may not be enforced by the CNI |
| Tenant -> shared platform | Shared caches, volumes, queues, admin endpoints, control/data plane coupling | Two controlled tenants and distinct sentinels; demonstrate the actual boundary crossing |
| CI/deployment -> production | Mutable artifact, federated token trust, shared runner/cache, secret leakage | Trace untrusted input to privileged job and deployed artifact; don't run untrusted pipelines with live secrets |

## IAM privilege escalation: the catalog in your head

Every provider has the same shapes with different verbs. Learn the shapes; look up exact verbs per provider at test time.

- **Pass/assume chains:** passing a stronger role to a compute service you control (EC2/Lambda/ECS, VM/Functions, Cloud Run) and then acting as that role. The pass is the bug; the compute service is just the vehicle.
- **Policy authoring:** creating/editing policies, attaching them, or creating new policy versions that quietly widen the principal's own grants.
- **Identity creation/modification:** creating users/keys, service accounts and keys, modifying trust policies, adding principals to privileged groups/roles.
- **Token minting:** service-account impersonation/token creation, OIDC/workload-identity federation with weak subject/audience conditions (any repo, any branch → cloud role), session-token services.
- **Compute hijack:** modifying Lambda/Function code, VM startup scripts, container task definitions, or deployment pipelines so the next run executes as the privileged identity.
- **Cross-account/cross-tenant trust:** external principals, missing external-ID/confused-deputy conditions, resource policies granting broad principals.
- **Data-plane shortcut:** direct data access (snapshot sharing, bucket policy, DB grants) that skips the identity ladder entirely.

For each candidate: prove with read-only identity verification or a canary action in the test boundary. Listing `Allow *` is a hypothesis; an executed, denied-elsewhere capability is a finding.

## Effective permissions are contextual

For AWS distinguish identity/resource policy combinations, explicit denies, session policies, permission boundaries, SCPs/RCPs and role trust. For Azure distinguish directory roles, app permissions, resource RBAC and managed identities; for GCP distinguish bindings/conditions, service-account impersonation and organization constraints. Do not flatten these into a generic "allow means exploit." Research the principal type and exact request evaluation before asserting escalation.

Policy simulators, static scanners and graph tools produce hypotheses. They may omit live conditions, resource policies or runtime identity. Validate decisive conclusions against controlled actual calls when permitted, or label them as configuration-derived rather than exploitation-confirmed.

Do not test a potentially destructive permission by deleting a real resource. Use read-only identity verification, a canary resource, an accurate dry-run or a reversible change in the agreed test boundary. Dry-run is evidence of only the checks it actually performs.

## When a credential surfaces: the first minute

Classify before using: long-term user keys, temporary session credentials, role credentials, service-account JSON, storage account keys, app secrets, and Kubernetes service-account tokens each imply different lifetimes and validation calls. Then, read-only first: caller identity (account, principal, session name) → attached/inline policies and group/role membership → trust policies (who can assume this, whom can this assume) → a bounded service-by-service permission probe where denials are data (they map the boundary). Never validate a found credential by writing or deleting; identity plus one read-only capability proof is enough. Found-credential handling: secure reference only, expiry/rotation noted in the ledger.

**Escalation verb shapes (look up exact verbs per provider at test time):** create keys/login profiles for other users; attach or author policies on self/group/assumable roles; add self to privileged groups; modify trust to allow self; create new policy versions and set them default; pass a stronger role to compute you control; update privileged function code/startup scripts/task definitions; mint tokens via impersonation or weakly-conditioned OIDC federation (any-repo/any-branch subjects); share snapshots/storage cross-account. Prove each with a canary or read-only call — a permissive policy document alone is configuration, not exploitation.

**Unauthenticated identity pools (Cognito-class):** client-exposed identity-pool IDs that grant guest credentials are tested by exchanging for credentials anonymously and calling caller-identity: reaching an authenticated identity as nobody is the finding; the role's permissions (storage, database scans, invoke, admin user operations) set severity. The same shape applies to any client-embedded cloud config (Firebase-style configs, RUM/analytics identities leaking account/role identifiers) — extract, exchange, identify, then bound the capability.

## Public storage and managed-service misconfiguration

Public/anonymous storage claims need a unique-marker proof: write your marker object and read it back from a clean session (for write claims), or read a known canary (for read claims) — listing alone and policy text alone are leads. Check bucket/container policy separately from ACLs, pre-signed URL scope/expiry, public snapshots, anonymous function URLs, and exposed managed databases/search/cache endpoints (unauthenticated data-plane APIs are criticals when they return real data). Verify in a local simulator first where the finding class allows it, and never exfiltrate real customer objects to prove readability.

## Metadata and workload identity (SSRF continuation)

From a proven server-side fetch ([web and API](web-api.md)): AWS IMDS distinguishes v1 (plain GET) from v2 (token PUT with TTL header, hop limits that pods/proxies break in interesting ways); Azure IMDS requires its header and serves managed-identity tokens per resource; GCP metadata requires its flavor header and serves service-account tokens. Test which the workload actually enforces, whether link-local is reachable from the fetch context, and what the obtained identity can do (separate proof). Blocked metadata refutes that request shape, not SSRF itself. Use minimum identity proof; rotate/clean up per engagement rules.

## Kubernetes and container specifics

Inventory namespaces, service accounts, Role/ClusterRole bindings, admission mode, pod security context, network policy/CNI, node metadata exposure, image provenance, secret distribution and cluster-admin interfaces.

From any pod foothold, the elite sequence is: read the mounted service-account token and namespace → ask the API server what this identity can do (self-subject review) → hunt escalation verbs in order of yield (`create pods` + privileged PodSpec → node; `get/list secrets`; `pods/exec`; `impersonate`, `bind`, `escalate`; `serviceaccounts/token` creation; `nodes/proxy`) → check the kubelet and etcd planes (kubelet API authorization, etcd read = every secret) → check cloud metadata reachability from the pod (node identity theft without workload-identity scoping). Workload creation can imply access to node-level resources unless admission restricts it; RBAC on API verbs alone does not constrain all PodSpec fields.

Check control-plane and data-plane isolation separately. A namespace isn't a complete security boundary. An apparent restriction may be warn/audit rather than enforce; a private cluster endpoint may remain reachable through a workload. Follow actual configuration to the runtime effect.

For a container finding record image digest, runtime, host/kernel version, effective capabilities, mounts and seccomp/LSM context. Escape claims require a demonstrated host boundary crossing (host mount write, socket control, kernel primitive with reachability). A generic vulnerable kernel version is not sufficient, especially with vendor backports and disabled features.

## Serverless, PaaS, and managed services

Function/event surfaces: untrusted event fields reaching privileged function code, environment-variable secrets with broad function roles, deployment-package write access (code update = privilege), layer/extension trust, VPC placement deciding metadata/internal reach. Storage/queues/topics: public and cross-account policies, pre-signed URL scope/expiry, event-driven confused deputies (bucket notification → privileged function). Registries: push rights = supply-chain write; pull of internal images leaks code/secrets. Databases: public endpoints, snapshot sharing, auth modes (IAM vs password), backup/restore to attacker-controlled destinations. Each is tested with canaries in the test boundary.

## SSRF chains and temporary credentials

First establish a server-side controlled fetch; then separately establish target reachability, metadata protocol/version requirements, credential availability and effective permissions. A callback from an egress proxy proves less than a callback tied to the intended workload. A blocked metadata request refutes that request, not all SSRF.

Use the minimum identity/capability proof. Do not dump credential sets, enumerate unrelated accounts or retain tokens unnecessarily. Redact raw captures and record expiry/rotation/cleanup obligations by secure reference.

## Close both planes

Reconcile tested principals, tenants, regions, service families, deployment paths and denied contexts. Explicitly list untested organizational policy, cross-account trust, management interfaces, regions or accounts. After remediation verify the original operation, legitimate access, sibling policies and credential revocation; "policy changed" alone is not proof of effective denial.

## When blocked in the cloud: research the next step

Cloud progress is enumeration depth plus one escalation edge. When stuck: (1) re-enumerate identity with a dedicated tool pass (Pacu/CloudFox/ScoutSuite-class for AWS, ROADtools/AzureHound-class for Azure, equivalent GCP enumeration) and diff against your manual notes — the edge you missed is usually a trust policy or a token-minting permission; (2) walk a published privilege-escalation matrix for the provider (Rhino-class catalogs list dozens of verb-level paths) and test each verb your principal actually holds, with canary proof; (3) research the specific service's policy-evaluation docs — conditions, resource policies, and cross-account rules decide most "should work but didn't" cases; (4) pivot planes: identity stuck → check data plane (storage policies, snapshots), deployment plane (CI roles, registries), and network plane (metadata reachability from workloads). Log every denied call: the denial message usually names the missing permission that is itself the next target.

**Field kit.** Posture scanners (Prowler, ScoutSuite-class) inventory; situational-awareness enumerators (CloudFox-class) and exploitation frameworks (Pacu-class for AWS) test edges; Entra tooling (ROADtools-class) handles token and device flows; detection-validation tooling (Stratus Red Team-class) proves telemetry for cloud techniques. Tool output is a hypothesis list — effective-permission proof comes from controlled calls under the real session context.

**Signature moves practitioners try early:** caller-identity first, always; enumerate attached policies plus trust policies in one pass (the trust is often the bug); test PassRole against every compute service you can create; check metadata reachability from every workload type, not just VMs; list storage policies separately from ACLs; hunt token-minting permissions (`token create`, impersonation, OIDC federation subjects) before data theft paths; check the deployment plane (CI roles and registries) when the runtime plane is tight.

## Research shelf (open these when stuck)

- [HackTricks Cloud](https://cloud.hacktricks.wiki/) — per-service attack and enumeration method for AWS, Azure, and GCP.
- [Pacu](https://github.com/RhinoSecurityLabs/pacu), [CloudFox](https://github.com/BishopFox/cloudfox), [ROADtools](https://github.com/dirkjanm/ROADtools), [Prowler](https://github.com/prowler-cloud/prowler) — enumeration, escalation matrices, and posture evidence.
- Provider primary docs: [AWS IAM policy evaluation](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_evaluation-logic.html), Azure RBAC and GCP IAM docs for the exact principal type.
- [Kubernetes security docs](https://kubernetes.io/docs/concepts/security/) — admission, RBAC, and pod security semantics.
