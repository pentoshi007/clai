# Security operations, hunting, detection and response

Use when the objective is investigate, detect, contain or validate defensive controls. Do not turn a suspected active incident into an offensive exploitation exercise. NIST SP 800-61 Rev. 3 places detection, response and recovery within broader risk management; adapt to the organization's incident authority and process. Defender advantage comes from visibility and reps: know exactly what your telemetry can and cannot see, and make every hunt end with better coverage than it started.

## Classify the job

- **Threat hunt:** test a behavior hypothesis using available evidence; success includes a well-bounded negative result and visibility gaps.
- **Detection validation/purple team:** distinguish successful execution, telemetry, rule match, alert delivery, analyst action and containment.
- **Incident response/forensics:** establish what happened and current risk while preserving evidence; containment may take precedence over complete observation under the incident lead's authority.
- **Exposure/vulnerability management:** verify applicability and reachable impact; prioritize remediation, then retest actual enforcement.

Confirm objective, time window/timezone, hosts/identities, data sources, retention and response authority. Recover existing incident scope rather than scanning adjacent systems by default.

## Evidence before interpretation

Preserve raw logs/artifacts with acquisition time, source, hash where appropriate and chain of custody. Work on copies; note time skew, ingestion delay, sampling, parser changes and collection gaps. Do not erase logs or "clean up" suspicious files before preserving evidence and receiving response direction.

Build a timeline that separates event time, ingest time and analyst observation. Correlate stable identifiers: principal/session, host/process tree, request/correlation ID, source/destination, cloud resource, file hash and related transaction. An IP address alone rarely establishes actor identity. Volatile evidence order matters (memory before disk before logs expire); follow the incident lead's acquisition plan and record deviations.

Record known facts, alternative explanations and the next discriminating query. An alert may be a true detection of benign admin/test activity; no alert may be missing telemetry rather than absent attacker behavior.

## Hunting from behaviors

Start with a concrete claim: a lower-tier identity requested unusual privileged access; a workload identity was used outside its normal context; an update child process performed an unexpected network action. Choose telemetry that can actually observe the behavior and explicitly state what it cannot observe.

Map relevant behavior to verified current ATT&CK/ATLAS techniques, but don't let the framework suppress unmodeled activity. Query a bounded cohort/time range, inspect representative raw records and compare a legitimate baseline. Expand scope/time based on linked evidence rather than searching every index indiscriminately.

Useful pivots include identity -> sessions -> devices -> processes -> network -> resources -> resulting state. Preserve causal uncertainty: a shared service account, NAT, proxy, VPN or delayed log delivery can make a superficially compelling chain false.

**Hunt craft that finds real intrusions:** hunt the seams attackers cannot avoid — new authentication contexts (impossible travel in identity terms, first-seen principal/host pairs), persistence artifacts against a known-good baseline, egress to first-seen destinations, privileged actions by non-privileged histories, and living-off-the-land binaries doing unusual things for their parent/user. Baseline the environment first; an anomaly is only a deviation you can name. Every hunt ends in one of three artifacts: a finding, a tuned detection, or a documented visibility gap with an owner. Hunts ending in "nothing found" without one of those wasted the hours.

## Detection validation as a pipeline

| Stage | Evidence needed | Frequent false conclusion |
| --- | --- | --- |
| Execution | Actual action/outcome in the relevant security context | Tool exit zero means technique worked |
| Sensor | Raw event with required fields/time/source | "No alert" means no event |
| Ingestion/parsing | Event reached the correct dataset with usable fields | Local log proves SIEM visibility |
| Rule/analytic | Exact rule version, conditions, window, match/suppression result | One matched event proves all variants covered |
| Alert/case | Routing, severity, dedup/suppression and delivery | Rule match means analyst saw it |
| Response | Documented analyst/control action and effective containment | An alert means the attack was blocked |

Use controlled benign emulation and agreed test windows. Verify cleanup and don't disable defensive controls or erase evidence to obtain a successful demonstration. When a test fails, localize the missing pipeline stage before changing the detection rule or rerunning the attack.

Test representative alternate procedures when they materially change observability: different parent/child process context, identity source, API, runtime or platform. Do not claim technique-wide coverage from a single known signature. Balance recall against legitimate baseline false positives and operational cost. Detection engineering loop: hypothesis → query/logic → backtest against history and benign baseline → deploy with version → validate with emulation → measure true/false behavior in production. Record detection-as-code state (repo, version, test cases) so regression is testable when platforms change.

## Mid-engagement IR detection (when you may not be alone)

During long external engagements, watch for evidence that a real attacker is active concurrently: pre-existing account lockouts you did not cause (your attempt math proves it), state changes between your snapshots that no test of yours explains, and defensive reactions inconsistent with your own traffic. Discipline: capture the before-state, diff after, and treat a single uncorroborated signal cautiously (recant when the diff explains it innocently). Unexpected lockouts or foreign state changes are themselves reportable findings for the client — escalate through the agreed channel promptly rather than hunting through an active incident. Your recon snapshots ([recon and surface expansion](recon-surface.md) regression diffs) double as the detection baseline; keep them.

## Response decisions

For a live incident, state the containment decision, expected risk reduction, evidence lost, business impact and reversibility. Coordinate host isolation, session revocation, key rotation, blocking and restoration through the incident authority. Do not rotate, delete or quarantine unilaterally just because access exists.

Determine initial access, executed actions, persistence, credential/token exposure, affected assets and scope of impact to the extent evidence supports them. Avoid unsupported attribution and precise dwell-time claims beyond retention. Distinguish evidence of access, collection, staging and actual exfiltration. Scoping uses the same pivot discipline as hunting, run to ground truth: every credential the compromised identity touched is suspect until proven unexposed.

## Forensics essentials under pressure

Acquire in volatility order, hash at acquisition, analyze copies, and keep a tool/version log so another examiner can replay. Host: memory, process/network state, persistence locations, timeline from filesystem/auth/service logs correlated to a master clock with skew noted. Cloud: control-plane audit logs are the memory of the cloud — preserve them before retention eats them, and record exact query windows. Conclusions separate observed artifacts from reconstructed narrative; label every inferred step.

## Remediation and recovery proof

Verify the defect/control was addressed on the affected build/configuration and that compromised credentials/sessions cannot still act. Confirm legitimate business behavior and required telemetry survive the fix. Recovery is not just a service becoming reachable; validate integrity, restored trust and monitoring for recurrence.

Deliver timeline, scope, confidence and alternatives, evidence references, containment/remediation actions actually taken, residual exposure, unobservable periods and next owner/actions. Use [evidence and closure](evidence-reporting.md) for concise defensible findings and retest outcomes.

## When blocked in operations: research the next step

Hunts stall on visibility, not cleverness. No telemetry for the hypothesis: prove the gap (run a benign emulation and show which pipeline stage stays dark), then research the platform's logging model — which events exist, at what verbosity, with what retention — and either enable the source through owners or rewrite the hypothesis to fit observable behavior. Alert without context: pivot on stable identifiers and baseline the principal/host before theorizing; research the service's normal automation patterns (updaters, admin tooling) to kill false chains early. Framework mapping stale: ATT&CK evolves (recent editions add AI-related techniques and split stealth/defense-impairment); verify technique definitions at reporting time. Also hunt the negative: alert on a source that stops logging. A hunt that ends with a new detection, a tuned rule, or a documented visibility gap succeeded; one that ends with "nothing found" and no artifact did not happen.

**Field kit.** Portable detection rules (Sigma-class) keep analytics SIEM-agnostic and testable; endpoint visibility platforms (Velociraptor-class) scale hunts and collections; emulation libraries ([red team operations](red-team.md)) provide the ground truth your pipeline is graded against. Detections live as versioned code with backtests, not as console folklore.

**Signature moves practitioners try early:** baseline the principal and host before calling anything anomalous; hunt first-seen pairs (user↔host, process↔destination, identity↔API); check the pipeline stage that is dark before writing rules; backtest every new analytic against history and benign admin tooling; alert on logging silence from critical sources.

## Research shelf (open these when stuck)

- [MITRE ATT&CK](https://attack.mitre.org/) — verify technique definitions at reporting time; editions change.
- [Sigma](https://github.com/SigmaHQ/sigma) — portable detection format and rule corpus method.
- [Velociraptor](https://github.com/Velocidex/velociraptor) — hunt and collection method at endpoint scale.
- [NIST SP 800-61 Rev. 3](https://csrc.nist.gov/pubs/sp/800/61/r3/final) and SP 800-86 — response and forensic process.
