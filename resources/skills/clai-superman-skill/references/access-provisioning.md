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

## Identity ladder (bounded, in order)

1. **Supplied credentials first.** If the program provisioned accounts (a supplied-credentials inventory), validate each live before creating anything. A supplied account counts only after a real authenticated view proves it works. Use it exactly as issued — never regenerate, substitute, or add a plus suffix.
2. **Catch-all native signup.** Fresh unique identities on configured catch-all domains, in order. Move to the next domain only after a deterministic domain rejection (`email domain not allowed`, `invalid email` before account creation). Captcha, generic 403, timeout, fraud rejection, or `security_not_allowed` are profile/egress diagnostics, not domain failures.
3. **Social sign-in.** Only when the target visibly offers that method, with distinct researcher-owned identities, one identity per target account. Clear only target-origin state before each attempt; preserve provider cookies. Never test the provider itself.
4. **Platform-alias fallback.** One fresh matching alias per required account, only after catch-alls and applicable social identities are exhausted (or the target explicitly requires the platform researcher domain): HackerOne uses `<base>+<unique>@<hackerone-alias-domain>`, Bugcrowd uses `<base>+<unique>@<bugcrowd-alias-domain>`. Never use one platform's alias on another, never reuse an alias, never use the bare alias.

**Blind-run identity rule.** Create new unique identities for native signup. Never log in with an account found outside the run-local ledger, except validated supplied credentials, the configured social fallback, and the final platform-alias fallback. Record `target_account_state=new|existing|unknown`; never claim an existing social account was freshly registered. Validate every usable identity live, then copy confirmed credentials into the run-local ledger. Never read canonical or prior-run credentials.

**Email verification.** Poll only the exact address (catch-all) or the forwarded destination (platform alias), filtered by expected subject and request timestamp. For passwordless targets, the login route is the credential: request the magic link/code for that identity and complete sign-in. For an expired activation/reset link, try the target's Forgot Password flow once, record the request time, and check only matching newer mail.

## Egress and profile ladder

Registration fails for profile, IP, geo, provider, or bot-wall reasons far more often than for application reasons. Vary one condition per pass and record a diagnostics row before each pass.

- **Pass 1:** expected geo, one complete pass (multi-step pages and email verification are part of it).
- **Pass 2:** fresh profile, same geo and provider — separates one exit-IP failure from a geo/provider failure.
- **Pass 3:** fresh profile in a different supported geo (prefer a different country than passes 1-2).
- **Pass 4:** change provider (same-country sticky exit when country-locked, otherwise another untried geo).
- **Pass 5:** most promising condition reached so far with a fresh exit IP.
- Never use rotating mode for signup; IP rotation breaks sessions. Warm-browse the target origin before changed-egress passes.
- **One pass per profile.** Never repeat the same submission on the same profile with unchanged conditions.
- **Release confirmed-failed leases promptly** after saving diagnostics and confirming the pass did not create an authenticated session. Never release a profile holding authenticated or uncertain state.
- **Classify conservatively:** one profile fails and later same-geo profiles succeed → profile/exit-IP block; both providers fail and same-geo alternate succeeds → provider block; two same-geo profiles fail and alternate geo succeeds → geo/provider reputation; all five fail with the same deterministic validation response → application or identity requirement, not profile-specific.

**Bot-wall handling.** Identify the vendor and fix the next fresh profile, not the payload:
- Kasada (`KPSDK`/`ips.js` + `KP_UIDz`): usually caused by stealth injector patches; disable the full stealth set.
- CDN bot protection (`_abck=~-1~` + 403 on POST): MITM TLS fails the edge sensor; the flow needs MITM off.
- Captcha unresolved after ~30s: record provider, version, iframe host, visible challenge text, token length, and whether a solver recognition request was seen. A recognition request plus an empty target token means the solver acted and the challenge was rejected; no recognition request with a custom iframe host usually means an unsupported widget.
- Supported token captcha fallback: at most one token job per distinct sitekey/profile condition, using the exact profile proxy, cookies, page URL, sitekey, and real browser UA; it does not submit the form — submit normally and verify the target response. `token-injected-target-unverified` is not success.
- Fingerprint reject, form error, blank page, or two fill attempts with no progress: next fresh profile.

**Hard blockers** stop a registration ladder early but never stop the phase: KYC documents, mandatory paid plan, invite-only, SSO-only with no usable social option, national-ID/strict-checksum fields, SMS with no available number, or program rules explicitly forbidding the auth sibling. An obvious deterministic wall does not justify repeating five unchanged native submissions; skip redundant passes and try the next identity route that could plausibly bypass it. A pre-auth identity rejection is exactly what the platform-alias fallback exists to defeat — advance to it rather than terminating.

## MFA persistence

Do not enable optional MFA merely for setup. If signup, onboarding, login, or usable product access requires MFA, complete it with a researcher-owned factor and make the account reusable before calling it confirmed.

- Record method (`none`, `email-otp`, `sms-otp`, `totp`, `push`, `passkey`, `webauthn`, or vendor method), destination/enrolled factor, and whether re-login with the saved factor was verified.
- For TOTP, capture the full `otpauth://` URI or visible manual Base32 secret before confirming enrollment. If only a QR is shown, decode it locally (`zbarimg`); never use an online QR/TOTP service. Generate the confirmation code locally (`oathtool --totp -b`). Never save an expired six-digit code as a credential.
- Capture every recovery/backup code when issued; store each account's codes separately. Mark a code consumed when used.
- A and B must have separate factors and seeds. Never enroll both accounts with one TOTP secret or treat A's recovery codes as B's.
- For push/passkey/WebAuthn/device-bound factors, record the enrolled device/profile and recovery path. If no reusable factor or recovery path can be preserved, label the account `MFA session-only`: keep the authenticated profile, but do not count it as durable reusable access.
- Store reusable MFA material only in the protected credential records (run-local ledger, sensitive findings file, access contract). Never place seeds, `otpauth://` URIs, recovery codes, or live OTPs in `raw/`, normal logs, screenshots, or reports.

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

Many programs list `www.X` while signup, login, account management, or the application API lives on `app.X`, `id.X`, `auth.X`, `account.X`, `login.X`, or `api.X`. A first-party sibling directly used by the listed application is part of the same target surface — following that flow is normal user behavior.

- Walk signup, verification, login, onboarding, account, and application routes on that sibling to establish access.
- Record each sibling with role and flow evidence (exact listed-target URL and redirect/link/form evidence) and include its hostname in the canonical scope host list.
- Passive DNS discovery or a suggestive hostname is not enough. Third-party identity providers, captcha, analytics, CDN, support SaaS, and payment processors remain external.
- A program rule explicitly excluding the sibling wins. Generic scope wording that names `www.X` does not exclude a directly linked first-party `account.X`, `auth.X`, or `api.X`.

## Account creation recipe

Write an operational recipe immediately after the first account succeeds, while the detail is fresh; the second account replays it without re-deriving anything. Include: working configuration (registration URL, email policy, catch-all/alias, inbox query, functional sibling, geo, egress mode, winning profile, stealth setting, capture mode); page sequence with field selectors, React prototype-setter needs, submit action, success signal; captcha provider/version/frame host/fallback result; verification type, address, poll endpoint, typical delay; MFA method, enrollment steps, destination/factor, re-login verification; success signal (final authed URL, session credential); provisioning and resource-graph steps; and a "what did NOT work" table with exact failure signatures and interpretations.

## Auth walk and handoff

After the first account is authenticated, walk the authenticated surface and mine it: dump auth state (cookies/storage), build a route manifest from SPA route tables, menu links, authenticated JS route strings, source maps, and the resource graph; drive the routes; mine traffic for endpoints and status codes; diff out the auth-only surface; pull auth-only JS chunks and source maps; collapse shapes; probe OPTIONS for allowed methods. Record auth-only endpoints as the top tier for the sweep. A thin walk has two causes — dead auth (everything redirects to login) or an un-provisioned surface (few routes existed) — and they need different fixes.

**Anomalies to flag, not pursue:** registration returning an auth token directly, API accepting extra fields (`role: "admin"`, `verified: true`), guessable verification tokens, login responses leaking internal fields, welcome emails leaking internal info, admin/internal endpoints reachable from a regular-user UI, other users' PII, API-key generation exposing a full key. Log them for the sweep; do not test them here.

## Account and browser safety

- **Mutation exclusivity:** never let two workers mutate the same account's state concurrently. Read-only/validation/IDOR work can share an account across separate profiles; account-mutating work cannot. The mutating concurrency cap equals the number of distinct usable accounts that can safely support the finding.
- **A is the clean control; B is victim, verification, and later disruptive-test identity.** Finish cross-account work before any action that could revoke B. Never transfer a lockout test from B to A, rotate identities/IPs to evade a counter, or wait through a cooldown.
- **Stop at the first availability signal:** 429, `Retry-After`, remaining-attempt warning, captcha/MFA step-up, resend cooldown, unexpected 401 from previously valid state, session revocation, password-change effect, or lockout email. Record the affected class partial/skipped with evidence and continue without that identity.
- **No generic spraying:** no generic login, password, OTP, MFA, reset, resend, or account-lockout spraying. Rate-limit absence is not a standalone finding; a bounded rate/scale check is allowed only at the end when a confirmed flaw needs repeatability to prove impact.
- **Browser hygiene:** desktop Chrome only for signup/login (phones are SMS inboxes only); one owner per profile; release by owner prefix, never by slot number; never release authenticated or uncertain state; never connect to VNC; never use direct `systemctl` or untagged profile acquisition.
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

**Field kit.** A CDP-capable browser with isolated profiles, a traffic-capture proxy, a researcher-owned mailbox with exact-address queries, researcher-owned SMS/MFA factors, a captcha solver or manual handoff, and a protected secret store. Missing integrations make their work BLOCKED or skipped, never tested-negative.
