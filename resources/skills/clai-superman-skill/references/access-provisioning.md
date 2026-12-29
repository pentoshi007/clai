# Access, accounts and authenticated surface provisioning

Use when an engagement needs researcher-owned accounts, an authenticated surface, or an access-mode decision before testing. Account setup is a phase, not testing: log anomalies, do not pursue them. The sweep and every later phase depend on the access contract this produces.

## Access modes

Compute the mode from actual outcomes, never from a label or a parse failure.

| Mode | Meaning | What it enables |
| --- | --- | --- |
| RICH | Both accounts authenticated and the walk found a real authenticated surface | Full sweep, cross-account classes |
| PARTIAL | One account, or the walk came back thin | Sweep runs; cross-account classes degraded or partial |
| UNAUTH | No account | Sweep runs unauth-mode: bundle/APK secrets, exposed APIs, admin/metrics/GraphQL, pre-auth bypass, supply chain |

UNAUTH is a productive mode, not a failed run: a large share of submitted criticals come from programs where no account was ever created. Never exit early on account failure alone, and never default to UNAUTH because a parse failed — read the contract.

## Authorized account access

Follow the `agent-browser` skill for sign-in and registration. Reuse an existing login only if it is the explicitly authorized test identity. Otherwise use supplied site-specific test credentials or a program-provisioned account. Register only with authorization. Never treat an unrelated signed-in account as a test identity. Do not change the account, profile or network to get past a rejection.

For CAPTCHA, Turnstile or similar checks, stop and record the site, step and visible error code. Leave the tab open and detach. No solver, stealth, fingerprint spoofing, token injection, proxy rotation or repeated submissions. Use official test keys only on an owned test deployment. Otherwise use an authorized official API or list the manual steps. Hard blockers such as invitations, KYC or unavailable factors remain blocked.

## MFA persistence

Do not enable optional MFA merely for setup. Use only the authorized test account's provisioned authenticator or email method; ask for manual SMS entry last. Record the method and confirmed outcome, not the secret. Never copy seeds, recovery codes or live OTPs into logs or reports. Do not mix factors across accounts.

## Resource graph: an account is not the goal

A usable product surface is. Registration can succeed while leaving the account at an empty onboarding shell. Detect the shell (incomplete onboarding wizard, dashboard with one "create your first X" CTA, nav items that route back to setup, empty collections) and provision it: create the smallest or lowest-cost primary resource the product is built around using a free tier or trial credits. Never add a payment card, spend real money, complete KYC, or accept a paid contract.

Assess every canonical category even when the product has no matching surface:

- `tenant-account`
- `primary-business-object`
- `workflow-instance`
- `upload-attachment`
- `invitation-member`
- `subscription-order-entitlement`
- `status-transition`

Each category is `usable` (real owned object with file-backed ownership evidence), `gap` (matching gap record; relevant later work is PARTIAL), or `not-exposed` (evidence that navigation, APIs, and the operation ledger were checked). Placeholder, demo, sample, unknown, or empty-state IDs never count as usable. Record type, tier, region, resource ID, owner identity, parent ID, console URL, creation endpoint, current state, and any trial-credit limit/expiry.

**Both identities need their own equivalents** for every cross-tenant-relevant type — not a share of A's. A missing child object does not prove a class dead: record the gap and route relevant work as PARTIAL. If provisioning requires payment, a card, KYC, a sales call, or a paid contract, record the hard blocker and still walk the surface and establish B.

## Functional sibling hosts

Scope rule for directly linked first-party siblings (`app.X`, `id.X`, `auth.X`, `account.X`, `login.X`, `api.X`): [recon and surface expansion](recon-surface.md#functional-sibling-hosts-and-surface-shape). During the access phase:
- Walk signup, verification, login, onboarding, account, and application routes on the linked sibling to establish access.
- Record each sibling with role and flow evidence in the canonical scope host list before using it.

## Account creation recipe

Record only non-sensitive steps, the approved hostname, expected sign-in indicator, verification method and sanitized failure codes. Do not include credentials, factors, cookies or browser state.

## Auth walk and handoff

Confirm the authorized account using the visible UI. A redirect to sign-in or an incomplete onboarding flow does not prove access. Do not export browser sessions or inspect unrelated tabs.

**Anomalies to flag, not pursue:** registration returning an auth token directly, API accepting extra fields (`role: "admin"`, `verified: true`), guessable verification tokens, login responses leaking internal fields, welcome emails leaking internal info, admin/internal endpoints reachable from a regular-user UI, other users' PII, API-key generation exposing a full key. Log them for the sweep; do not test them here.

## Account and browser safety

- **Mutation exclusivity:** never let two workers mutate the same account's state concurrently. Read-only/validation/IDOR work can share an account across separate profiles; account-mutating work cannot. The mutating concurrency cap equals the number of distinct usable accounts that can safely support the finding.
- **A is the clean control; B is victim, verification, and later disruptive-test identity.** Finish cross-account work before any action that could revoke B. Never transfer a lockout test from B to A, rotate identities/IPs to evade a counter, or wait through a cooldown.
- **Stop at the first availability signal:** 429, `Retry-After`, remaining-attempt warning, captcha/MFA step-up, resend cooldown, unexpected 401 from previously valid state, session revocation, password-change effect, or lockout email. Record the affected class partial/skipped with evidence and continue without that identity.
- **No generic spraying:** no generic login, password, OTP, MFA, reset, resend, or account-lockout spraying. Rate-limit absence is not a standalone finding; a bounded rate/scale check is allowed only at the end when a confirmed flaw needs repeatability to prove impact.
- **Browser hygiene:** use only the authorized test account and your pinned tab. Never clear shared state, switch accounts, use a personal account for testing or transfer login state. If independent identities require separate sessions, report the isolation requirement instead of launching a new profile.
- **No researcher-identifying headers.** A real attacker does not send `X-Bug-Bounty: <handle>` or add `X-Forwarded-For: 127.0.0.1` "just in case". Auth headers (`Cookie`, `Authorization`) and explicit test-payload headers are the payload itself and are allowed. Program rate limits and prohibited techniques remain law; a 403/WAF block is data, not a verdict.

## What NOT to do

- Do not test for vulnerabilities during setup; log signals and let the sweep pursue them.
- Do not stop the target because account setup failed; UNAUTH is productive.
- Do not report a usable state you did not reach; an account at an onboarding wall is PARTIAL, not RICH.
- Do not give B a share of A's resource; it needs its own or cross-tenant testing is impossible.
- Do not use real personal email or phone numbers; do not KYC test accounts with real documents.
- Do not log credentials anywhere except the protected credential records.
- Do not submit forms, click destructive buttons, or log out during the walk.
- Do not register on hosts outside the canonical scope host list; evidence-backed first-party functional siblings belong in that list before use.
- Do not let a provisioning wall pass without recording it and reducing the access mode.

**Field kit.** An authorized browser session, test mailbox, test-account MFA and a protected secret store. Verification challenges require a manual handoff. Missing integrations make their work BLOCKED or skipped, never tested-negative.
