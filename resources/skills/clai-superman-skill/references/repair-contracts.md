# Repair contracts by component

Use for remediation and review of known defects. Select the affected component, not the whole list. Translate the expected property into an assertion against a synthetic fixture in the project's existing test suite. Preserve legitimate behavior. A test of a mock proves the mock's contract, not production rollout. Record actual results separately from recommendations.

## Application and data lifecycle

| Component | Owner's repair obligation | Evidence for accepting the change |
| --- | --- | --- |
| Business logic, fintech, retries and races | Enforce allowed state transitions atomically and bind idempotency to the operation. Use exact currency units. | A replayed fixture yields one journal entry and the same result; an independent purchase still settles. Debits and credits reconcile through reversal. |
| Exceptional conditions | Define rollback, compensation and retry semantics for each partially completed operation. Deny access when policy cannot be evaluated. | A simulated dependency failure leaves a documented recoverable state, no orphan grant and a useful redacted error. Recovery completes exactly once. |
| API versions, shadow APIs, SPA | Maintain an owned version inventory with retirement dates. Apply policy at the service, not only in client navigation. | Release manifest and service contract agree; retired versions are absent or explicitly disabled. Current supported clients retain expected functionality. |
| GraphQL, gRPC, WebSocket | Apply common object and field policy across resolvers, RPC handlers and subscriptions. Define revocation semantics for active streams. | Contract fixtures assert permitted fields, explicit denials and stream termination at the documented boundary. No restricted values in partial errors. |
| Session, OAuth, SAML, JWT, MFA and recovery | Use maintained validators and explicit trust configuration. Bind session assurance and revocation to the account lifecycle. | Provider conformance results and local lifecycle assertions cover valid sessions, expiry, logout and recovery. Recovery does not silently grant stronger assurance. |
| Abuse controls, CAPTCHA, login throttling | Apply consistent server-side policy with bounded recovery and accessible alternatives. | Synthetic counter and clock fixtures demonstrate policy transitions and legitimate recovery; no real user lockouts. |
| Browser, HTML, DOM, templates | Keep untrusted values as data using context-aware rendering; restrict embedding and cross-origin access by policy. | Rendered text matches fixture data without changing document structure. Browser tests preserve approved integrations and enforce isolation. |
| Redirects, CSRF, host and origin policy | Use configured canonical origins, approved destinations and framework request-integrity protections. | Framework tests show legitimate navigation and forms succeed while out-of-policy requests leave state unchanged. |
| Cache, proxy and HTTP framing | Align gateway and application parsing; isolate private responses and reject ambiguous messages consistently. | Protocol conformance suite passes across supported hops. Cache policy tests show private responses excluded and public content still reusable. |
| SQL, NoSQL, LDAP and command execution | Use typed parameters and fixed operation structure. Remove shell interpretation where possible. | Repository or adapter tests assert values remain separate from operation structure, including empty and internationalized values. |
| XML, deserialization, uploads and filesystem | Restrict formats, disable external resolution, bound processing, isolate storage and enforce ownership. | Parser tests use inert fixtures, no external I/O, bounded errors and cleanup. Valid files round-trip with intended metadata and permissions. |
| Outbound services | Centralize destination policy and least-privilege network access. | A fake transport records only approved service calls; denied decisions produce no outbound operation or credential forwarding. |

## Release and infrastructure

| Component | Owner's repair obligation | Evidence for accepting the change |
| --- | --- | --- |
| Next.js, Node.js, Laravel, Spring Boot, ASP.NET | Bind the fix to the deployed framework version, production build profile and shared server policy. Keep diagnostics private. | Release-mode integration tests exercise the actual policy chain; deployed manifest and configuration match the tested build. Generated client artifacts contain only public settings. |
| CI/CD, dependencies, source leaks | Separate untrusted build inputs from release authority. Verify provenance, minimize job permissions and rotate exposed material via its owner. | Signed artifact digest matches deployment, policy tests limit jobs, and the owner confirms revocation. Removing a file alone is not containment. |
| Cloud IAM and Kubernetes | Constrain effective permissions, workload identity, admission and storage access to the documented service needs. | Policy simulator or configuration tests show required operations permitted and disallowed operations denied, including inherited grants. Verify rollout separately. |
| Entra, M365, SharePoint, Okta | Reconcile directory groups, sharing rules, consent, session lifetime and deprovisioning ownership. | Redacted entitlement snapshots show expected access before and after the lifecycle event, accounting for propagation time. |
| DNS, TLS, enterprise VPN, NTLM and vCenter | Maintain service ownership, certificate lifecycle, approved authentication policy and supported management releases. | Inventory and change records match the intended bindings, renewal state and vendor patch level. Document exceptions and retirement dates. |
| Android, iOS and desktop | Keep private material in platform-protected storage and apply release-mode privacy rules to logs, backups and shared data. | Synthetic lifecycle tests cover sign-out and account changes. Inspect the release configuration, not only the debug profile. |
| AI agents, RAG and vector stores | Enforce document policy independently of the model through retrieval, cache and citation. Gate side effects at the tool boundary. | Synthetic corpus labels agree with retrieved IDs and citations after access changes. Denied tool decisions leave no action receipt. Report trial counts and model/config versions. |
| Web3 and token contracts | Document supply, fee, authority and upgrade invariants, including rounding and emergency controls. | Local accounting assertions reconcile balances and supply; privileged changes match governance policy. State the chain and contract revision covered. |

For conflicting evidence or partial rollout use [triage](triage.md). If no fixture, owner policy or deployed version is available, state the specific gap instead of marking the repair verified.
