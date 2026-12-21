# Source audits, changes and supply-chain trust

Use for security code review, repository audits, dependencies, CI/CD and release pipelines. A code audit is not an invitation to edit, install or execute the repository; preserve the user's requested mode. Treat untrusted repositories and build hooks as attacker-controlled input. Elite auditors think in attacker-controlled data flowing to privileged interpreters. Everything else is navigation. Findings cover first-party production code: exclude test code, build and packaging scripts, vendored or third-party code, generated code and documentation — except security-relevant infrastructure configuration checked into the repository (reverse-proxy and nginx directives, trust-proxy settings, header forwarding, TLS termination, CORS policy), which is in scope when it changes the application's security assumptions.

## Build a causal model before searching

Identify entrypoints, privilege domains, data models, authoritative state, trust boundaries and sensitive sinks. Follow one representative normal operation end-to-end. Record version/commit, relevant configuration and deployment assumptions. Tests and comments express intent; actual call sites and runtime behavior determine the contract.

Search to navigate; read the code that proves a claim. Trace attacker control through parsing, normalization, validation, policy, serialization, persistence, workers and the final interpreter. Include indirect calls, registries, generated routes, plugins, FFI and conditional compilation when applicable. An unchecked value becomes a vulnerability only if it reaches a security-relevant operation under the attacker model.

## Audit from both directions

- From exposed inputs, ask what authority they can influence and where checks can be skipped.
- From privileged sinks, ask every caller, transformation and assumed precondition.
- From invariants, ask which operations can create a forbidden state and which failure/retry paths escape enforcement.
- From identity transitions, ask where authority is cached, copied, delegated, revoked or reconstructed.

Reconcile forward and backward paths. A source pattern with no reachable sink and a dangerous sink with only trusted input need different dispositions from an end-to-end vulnerability.

**Invariant-first auditing (how zero-days are found in code).** Write the security invariants the system must hold (see [novel research](novel-research.md)). Then hunt violations by reading state transitions: create/update/delete/restore/migrate, approval, revocation, expiry, retry, partial failure. Logic bugs cluster where two operations share state without sharing enforcement. Follow the money/identity/state, not the linter.

**Completeness artifacts for a large audit.** When the codebase is big or partitioned, the audit needs an artifact that proves nothing was silently dropped:

1. **Inventory every attacker-reachable input first** (routes/handlers, RPC methods, message consumers, file parsers, uploads, imports/exports, webhooks, scheduled jobs with external influence) with `file:line` for each handler. Write it to the workspace before deep tracing.
2. **Build the shared defense catalog before hunting:** middleware, auth wrappers, sanitizers, ORM base classes, framework validators and their enforcement order. Later elimination searches the whole codebase for these, not only the partition.
3. **Trace forward per input and per vulnerability class**, down to the actual sink source (search navigates; reading the code judges).
4. **Close every inventory line with an explicit disposition:** traced to a sink, tested and safe, or eliminated with cited evidence. A candidate failing reachability, attacker control, or new capability is a hardening note, never a finding.
5. **Audit every parameter at each outbound call site**, not only the traced input; a scoping parameter (tenant, account, owner id) substituted, dropped, defaulted or widened between validation and the call is an authorization-bypass candidate. A sink is cleared only when all its call sites are checked; a property is server-controlled only when all its writers are.
6. **Cross-check counts before summarizing:** every inventoried entry appears exactly once as confirmed, eliminated, or downgraded; every confirmed finding has its PoC and disposition.
7. **Never stop at an abstraction boundary:** a router, dispatcher, middleware chain, strategy selector or callback is a fork into multiple traces — follow each to its conclusion. An early-return guard protects only what it validates; a sanitizer whose scope mismatches the sink (an HTML encoder guarding a URL, URL-encoding guarding SQL) is itself a finding. Follow input through stores to every reader, and through responses when it controls a scheme/host/port or selects a resource — enumerate response-mapper fields for sensitive data reaching the caller.
8. **Transitive caller search on every candidate sink:** grep all callers, then callers of callers, to entry points or exhaustion; every additional production path is a potential finding. Search output navigates; reading the sink source judges.

## Language/runtime families

| Surface | Useful hypotheses |
| --- | --- |
| JS/TS | Prototype mutation and reachable gadgets, coercion/null/undefined, own versus inherited properties, path/URL resolution, DOM/IPC sinks, async state races, dynamic import/eval and unsafe deserialization |
| Python/Ruby/PHP | Template/evaluation/deserialization reachability, shell/argument boundaries, dynamic dispatch, path handling and framework authorization/order |
| JVM/.NET | Deserialization/XXE where enabled, expression/template sinks, reflection, unsafe type resolution, security context propagation and framework configuration |
| Go/Rust | Parser/state/concurrency mistakes, path and numeric conversions, unsafe/FFI, ownership assumptions, cancellation/deadline behavior, resource/authorization logic |
| C/C++ | Bounds/arithmetic/lifetime, type confusion, concurrency, parser state, format strings and system-call privilege boundaries |
| SQL/config/IaC | Row/tenant policy, parameter binding, trigger/procedure authority, policy evaluation, defaults/fallbacks, secret references and drift |

These are search directions, not findings or an exhaustive language inventory. Research unfamiliar runtime semantics and exact dependency versions. Safe languages still permit logic and trust-boundary vulnerabilities.

Also audit the seams frameworks hide: middleware/filter ordering (auth before or after parsing?), exception handlers that fail open, default configurations differing from docs, ORM raw-query escapes, serializer field exposure, background-job deserialization of stored payloads, and multi-tenancy filters applied in some query paths but forgotten in exports/counts/search.

## Differential review

For a change, establish the old invariant, the new behavior and affected callers. Inspect removed/relocated validation, changes in defaults, privilege/identity propagation, error handling and parsing order. Read nearby history or security patches when they explain a non-obvious constraint. Line count is not risk: a small key-selection or authorization change can cross a large boundary.

Assess transitive impact through callers, shared helpers, API/schema compatibility, generated consumers and background jobs. A refactor can change enforcement order without changing the nominal API. Test the original supported path and an alternate/error path; don't label missing tests themselves an exploitable vulnerability or inflate severity for absence of coverage alone. Patch archaeology cuts both ways: diffing a vendor's security fix against the prior release is the fastest honest route to the bug class, its siblings, and its incomplete-fix variants.

## Static analysis that earns its cost

Use CodeQL, Semgrep or other analyzers when a modeled family benefits from scale. Configure languages, build modes, generated/excluded files and dataflow assumptions deliberately. Preserve machine-readable results and actual coverage limitations.

For a custom rule, start with a real seed and positive/negative fixtures; confirm the known instance hits. Broaden the root-cause pattern along meaningful axes and triage all candidate classes. Tune against false positives without excluding a plausible variant merely for convenience. A SARIF record or taint path is a hypothesis until reachability, guards and impact are checked. Elites write queries from a confirmed bug outward (variant analysis) rather than running default packs and drowning. See [novel research](novel-research.md).

Use [novel research](novel-research.md) for properties, differential testing and variants. Do not claim the entire repository audited when only changed files or reachable service paths were examined. State the audited slice (entrypoints, modules, commit range) and the unexamined remainder as a coverage statement.

An offline source-surface extractor is the fastest first pass on a supplied repository: it runs without executing target code, skips build, dependency and VCS directories, rejects symlinks resolving outside the source root, caps its lists, and redacts matched secret literals to a preview with a hash. It yields routes, auth hints and sink `file:line` locations to review in priority order; open only the flagged locations and read the data flow before testing. Static sinks are leads, not findings. A scan result reported as unexecuted or unavailable means the PoC did not run — not that the code is clean; verify in a sandbox or lab and report only reproduced findings. When execution is genuinely impossible, a static trace PoC must name the concrete input at the entry, `file:line` at every propagation step, the literal dangerous value reaching the sink, and the concrete impact, labeled `static-analysis-unexecuted`; when it is possible, deploy the component locally and prove the attacker's goal end to end.

## Dependencies and build/release chains

Trace untrusted contribution/package/artifact -> execution context -> credentials/signing authority -> published artifact. Examine lockfiles and resolved transitive versions, optional/platform dependencies, postinstall/build scripts, private/public namespace resolution (dependency confusion: internal names resolvable on public registries), registries, vendoring, generated code and update channels.

Version-match advisories to the installed artifact and configuration; check vendor backports and reachable feature paths. Distinguish vulnerable dependency presence, reachable vulnerable functionality and demonstrated exploit impact. Package popularity, staleness and concentration are risk signals, not proof of compromise. Typosquat/lookalike and maintainer-account signals are leads requiring the same reachability discipline.

For CI, inspect events, permissions, untrusted contexts expanded into scripts, privileged checkout, reusable workflows, runner reuse, artifact/cache trust, environment approvals and OIDC subject/audience conditions. The canonical chain: untrusted PR/fork input → expression injection into a privileged workflow → token/secret access → poisoned artifact or cache → release. A workflow triggered by an untrusted PR may have different privilege than one triggered in the base repository. Never execute an adversarial PR on a runner holding production secrets to validate a suspicion. Check `pull_request_target`-class privilege inheritance explicitly; it is the GitHub Actions bug that keeps giving.

For releases, check source/artifact binding, signer/key access, immutable action/dependency references, provenance (SLSA-class attestations: verify, don't admire), promotion, rollback and verification at installation. Signing a compromised artifact doesn't make its source trustworthy. A tag pin and a full immutable commit pin have different guarantees. Verify the verifier: installers and updaters that fetch over TLS but skip signature checks are findings, proven with controlled artifacts.

## CI/CD attack depth

Pipelines are privilege machines: untrusted input in, production credentials out. Build the trigger-to-permission matrix for every workflow/job (trigger event, who can fire it, checkout content, token permissions, runner trust, cache/artifact trust).

- **Untrusted-input injection:** PR/issue titles, branch names, bodies, and labels interpolated into shell steps execute as the workflow. The dangerous shape is privileged triggers (target-branch/fork-PR patterns) that checkout or execute attacker content with secrets present. Prove data flow into the sink first; a privileged trigger whose untrusted input never reaches a sink, or input safely passed via environment variables, is not injectable — retract those.
- **Runner trust:** self-hosted runners reachable from public/fork workflows, shared caches and artifacts across trust levels, and mutable action references (tags/branches instead of full SHAs) are the persistence/supply vectors. Pinning and per-job token scoping are the fixes to verify.
- **OIDC federation:** cloud roles assumable from workflow identity with wildcard subject conditions (any repo/branch) collapse the boundary — prove by assuming the role from a controlled workflow and calling caller-identity, not from trust-policy text.
- **Jenkins-class controllers:** anonymous script consoles and CLI file-expansion reads chain to credential-store theft and admin. A console returning a login page is not anonymous access; require your command output or real file content, with version-in-range confirmation.
- **Secrets in logs/artifacts/images:** masked values leak via derived encodings and pre-mask output; build artifacts and image layers retain secrets deleted in later layers. Validate recovered secrets as verified-only (a read-only authentication), never by possession of a string.
- **Terraform/state leakage:** state files in public storage/repos contain live credentials — extract and prove one credential read-only; state with only IDs/ARNs is not a leak.
- **Dependency confusion and typosquats:** internal package names mined from bundles, manifests, and configs are checked against public registries; a registerable internal name used by builds is the finding, proven by build resolution behavior in a controlled project — never publish to production namespaces outside agreed scope. Pinning, scoped registries, and lockfile integrity are the remediation checks.

## Secrets and configuration in code

Classify every discovered secret by proven capability (revocable? scoped? production?), never log values, and treat committed-secrets findings as rotations-plus-history problems (the secret lives in git history after deletion). Configuration review follows the same rule: a dangerous default is a finding when the deployment actually inherits it, proven from effective config, not from a sample file.

## Proof and remediation

Write a minimal regression case that exercises the actual caller and violated invariant. Show attacker control, path, guard failure and consequence. If permitted to fix, change the root cause, preserve legitimate behavior and test siblings and negative cases. If the task is review only, deliver the evidence and fix recommendation without mutating the project.

Report exact files/lines/commit and configuration, not unsupported deployment claims. A code-level defect can be confirmed while remote exploitability remains untested. Keep that distinction in severity and reproduction, and state the repository/deployment areas not assessed. Remediation guidance names the enforcing layer (validate at the boundary, authorize at the service, encode at the sink) rather than "sanitize input."

## When blocked in code and CI: research the next step

Audit stalls usually mean the model of the system is wrong, not that the bug is absent. Taint path dies at a wrapper: research the framework's dispatch (filters, middleware order, dependency injection, event buses) at the exact version, and instrument or test the runtime path. Static tools drown you: switch to seed-driven variant analysis from one confirmed instance and write a custom query instead of running bigger default packs. CI chain unclear: draw the event-to-permission matrix for the exact trigger (fork PR, target-branch, reusable workflow, cache and artifact trust across runs) and research the platform's current privilege-inheritance rules; real incidents (compromised popular Actions, publish-token theft) show the durable lesson: pin actions to full SHAs, scope tokens per job, prefer OIDC over long-lived secrets, and never let untrusted code share a runner or cache with publishing. Dependency question unresolved: verify reachable code paths and backports in the vendored artifact, not the advisory headline.

**Field kit.** Query engines (CodeQL-class) and pattern scanners (Semgrep-class) earn their keep with custom, seed-driven rules; dependency and reachability analysis decides advisory applicability; provenance verification (Sigstore/SLSA tooling) closes the release loop. Default rule packs without a seed bug and triage discipline produce noise, not audits.

**Signature moves practitioners try early:** grep for sinks (exec, eval, deserialize, raw query, template render) then walk callers backward; read the auth middleware and its ordering before feature code; diff the last security fix and search its pattern repo-wide; list CI triggers against permissions in one table; resolve the lockfile's transitive surprises (postinstall scripts, namespace collisions) before exotic bugs.

## Research shelf (open these when stuck)

- [CodeQL](https://codeql.github.com/) and [Semgrep](https://semgrep.dev/) docs — query/rule construction from a seed bug.
- [GitHub Actions security docs](https://docs.github.com/en/actions/security-for-github-actions) — trigger and privilege semantics.
- [SLSA](https://slsa.dev/) and [Sigstore](https://www.sigstore.dev/) — provenance levels and verification method.
- The dependency's own changelog, advisories, and fixed-version diff for reachability truth.
