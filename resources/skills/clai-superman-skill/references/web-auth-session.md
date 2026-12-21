# Authentication, session, and account takeover

Use when the surface is login, registration, recovery, MFA, session, OAuth/OIDC, SAML, JWT, or any flow that mints or changes identity. Parent method: [web and API](web-api.md). The question is never "does the check exist" but "which path skips it, which parser disagrees about it, and what identity does the accepted artifact actually bind."

## The ATO funnel: think in paths, not bugs

Account takeover is an outcome with many entrances. Hunt the funnel, cheapest entrance first:

1. **Recovery** — reset-token flaws, host-header poisoning, recovery that bypasses MFA.
2. **Object authorization on identity objects** — IDOR on email/password/profile change (see [web and API](web-api.md) authorization matrix).
3. **Federation** — OAuth/SAML/JWT confusion that mints a session for the wrong principal.
4. **Session** — fixation, non-rotation, non-revocation, cross-portal token reuse.
5. **Credential attacks** — legacy endpoints without rate limits, oracles that confirm valid users.
6. **Enrollment edges** — invitation, account-linking, email-change, and verification flows that grant stronger assurance than login.

Prove takeover on a second controlled account (victim B) driven from attacker A's session. "The endpoint returned 200" is not takeover; a durable session or changed credential on B is.

## Map every authentication entrance

List each entrance separately — they rarely share enforcement: main login, admin login, API login, mobile API, partner/support portals, legacy protocols (XML-RPC, basic-auth APIs, old API versions), SSO callbacks, and passwordless/magic-link endpoints. For each record: mechanism, rate-limit state, MFA state, session type issued, and which user store it checks. The classic critical is the branded SSO login with MFA beside a legacy endpoint checking native passwords with no throttling and no MFA. Probe legacy entrances early on any custom-branded login.

Also map exits and changes: logout, password change, email change, MFA enroll/disable, session revoke-all, account delete, and recovery. Each is an authentication decision; test whether it demands the assurance it should (current password, step-up MFA) and whether it revokes what it should (other sessions, remember-device tokens, API keys, refresh tokens).

## Registration, login, and credential testing

- **Targeted identities only.** Test the users you were authorized to test with owner-sanctioned patterns; stop at the first authentication with one read-only proof and record "authorized by owner" beside the evidence. Never lock real users out or spray outside the agreed list.
- **Lockout probe before any login battery.** Many daemons blackhole connections after N attempts without ever locking the account. Send a tiny probe burst first and measure the ban window: a fast matrix that dies at attempt N proved a defense, not a harness failure — say which, and correct the claim.
- **Uniform errors yield to a crash differential.** If one identifier returns 500 while others return the standard error, validate with random controls on the same domain before calling it an oracle.
- **Normalization confusion:** case, whitespace, Unicode, and email canonicalization (`+` tags, dots, IDN) creating duplicate or colliding accounts. Register the variant, then test which account receives recovery mail and which identity sessions bind to.
- **Verification gates that are UI-only:** skip the verification step and call the post-verification API directly with the unverified session; replay a verification token against a different account; check whether unverified accounts can use sensitive operations.
- **Oracles:** distinct errors, timing, or response sizes for valid vs invalid users, and for correct-password-wrong-MFA vs wrong-password. An oracle plus weak throttling is a credential attack; alone it is usually an observation.
- **Type and parser confusion:** array/object values in credential fields (`password[]=`, JSON objects where strings are expected), null bytes, and very long inputs reaching different code paths. Confirm with a well-formed control — a malformed-body 400 that skips auth is a layer-ordering artifact, not a bypass, until a well-formed request also skips it.

## Password recovery (highest yield per hour)

Test each property on controlled accounts:

- **Token quality:** entropy and format (sequential, time-based, short numeric), lifetime, single-use, binding to the account and to the requesting session, invalidation after password change or a newer request.
- **Link construction:** reset URL built from `Host`, `X-Forwarded-Host`, `X-Host`, or a `domain`/`redirect` parameter. Send the request with an attacker-controlled host value and confirm from the received email (or a controlled mailbox/domain) that the link points to you — a reflected header alone proves nothing. Dual-host and parameter-pollution variants reach different mailer code paths.
- **Leak channels:** token in `Referer` to third-party resources on the reset page, token returned in API responses, token valid across accounts, reset for one identifier (email) changing another (phone-only account).
- **Flow equivalence:** reset via API/mobile/old version with weaker checks; reset that logs the attacker in directly; reset that bypasses MFA while normal login cannot; password change without current password or step-up (chain with any session-theft primitive for persistent ATO).
- **Host-header sibling surfaces:** the same host trust usually builds absolute URLs everywhere — invitation links, email-verification links, OAuth callbacks, and exported documents. One poisoning proof seeds the family.

## MFA and step-up

- **Enforcement placement:** MFA checked at login but not on API/mobile/legacy entrances; MFA state carried in a client-controlled value (cookie, JWT claim, `mfa_verified` field); MFA skipped when a remember-device, SSO, or recovery path is used.
- **Code mechanics:** OTP reuse, no expiry, no attempt limit per code vs per account, response manipulation only counts if the server accepts the forged state — always confirm with a server-side effect.
- **Enrollment races and recovery equivalence:** enrolling a new factor without re-auth, backup-code generation/reuse, support/recovery flows that reset MFA with weaker proof than enrollment required.
- **Step-up binding:** sensitive changes (email, password, payout details, role, API keys) must demand fresh assurance server-side. Test each change with a stale or low-assurance session.

## Sessions

- **Lifecycle:** fixation (pre-auth ID survives login), rotation on privilege change and MFA completion, invalidation on logout, password change, email change, and revoke-all — then replay the old artifact on each entrance, including API and mobile.
- **Cross-context reuse:** tokens/cookies from partner, staging, or support portals accepted by the main or admin app; wildcard cookie domains letting a compromised sibling subdomain set sessions for the parent; JWTs accepted across services/tenants (audience confusion).
- **Cookie attributes** (Secure/HttpOnly/SameSite) are defense-in-depth observations unless you demonstrate the concrete theft or sending path that makes one decisive.

## JWT: forge to an objective, not to a decode

A decoded JWT proves nothing. The finding is an accepted token for the wrong context. Work the key-selection surface:

- **Algorithm confusion:** `alg:none` variants (empty signature, case/whitespace variants), RS256→HS256 signing with the public key as HMAC secret. Use a JWT tool; never hand-encode base64.
- **Key selection injection:** `kid` as path traversal to a known file, `kid` as SQL injection into the key lookup, `jku`/`x5u` pointing to an attacker JWKS — each only where the verifier actually honors the header; prove by acceptance, not by sending.
- **Weak HMAC secrets:** offline cracking against wordlists only with evidence the secret is weak (a cracked secret is proof; an uncracked attempt is a gap). Drive a confirmed forge to the admin objective — do not stop at "token accepted" on a low-value endpoint.
- **Claim binding:** `iss`/`aud` unchecked, tenant/role claims trusted from the token without server lookup, expired tokens accepted, signature verified on a different byte string than the one interpreted (canonicalization).

## OAuth and OIDC

Map the flow first: authorization request (`client_id`, `redirect_uri`, `state`, `nonce`, `response_type`, PKCE), callback handling, token exchange, and account-linking. Then:

- **`redirect_uri` validation:** exact-match failures via userinfo (`https://legit@evil`), subdomain extension (`legit.evil.com`), path traversal on the legitimate host, parameter pollution (first vs last wins), fragment tricks, and open-redirect chaining on the whitelisted domain. Server acceptance is only half the proof: confirm in a real browser that navigation actually lands on the attacker host — URL parsers disagree, and a server prefix-match that the browser routes back to the legitimate host is not code theft.
- **`state`/`nonce`/PKCE:** remove, fix, and replay each; check server-side (not just client-side) validation; test code flow accepted without PKCE where PKCE was required; test response-type mixing and code/token accepted by the wrong client.
- **Account linking:** linking by unverified email, OAuth CSRF (attacker code bound to victim session via missing `state`), IdP-initiated surprises, and scope upgrade at the token endpoint.
- **Leak channels:** codes/tokens in query strings leaking via `Referer`, logs, or third-party page resources; mobile deep-link handlers loading attacker URLs with tokens attached.
- **Dangling-subdomain chain:** wildcard `redirect_uri` plus a claimable dangling subdomain equals code delivery to the attacker. Subdomain discovery: [recon and surface expansion](recon-surface.md).

## SAML and SSO assertions

Capture and decode a real assertion, then test the verifier, not the format: unsigned assertions accepted, signature stripping, XML signature wrapping (XSW — duplicate assertions where validator and consumer read different ones), comment/truncation confusion in `NameID`, audience/recipient restriction missing, assertion replay beyond lifetime, and IdP-initiated flow accepted unexpectedly. Parser differentials between SAML libraries are version-specific — research the exact library and version before claiming a variant. Cross-IdP reuse (assertion from a partner IdP accepted by the main SP) is the enterprise variant of cross-portal token reuse.

**Refresh and device-bound sessions:** rotated refresh tokens must invalidate the whole family on reuse — replay an old refresh token after rotation and check whether both branches live. Where device-bound session credentials are offered, test the downgrade: is the unbound cookie still accepted when the device proof is stripped? Session identifiers must carry real entropy; IDs decodable to counters, timestamps, or user IDs are predictable regardless of length.

## Credential attacks and abuse controls

Distinguish four rate-limit states and never collapse them: no limit, per-IP only, per-account only, and global/behavioral. Test which applies per entrance (login, OTP, reset, legacy endpoints) using controlled accounts and agreed limits. IP-rotation headers (`X-Forwarded-For`, `X-Real-IP`) only bypass limits when the app trusts them — prove the counter resets, and report the trust as the finding, never as volume. Path-case and format variants (`/api/`, `/api`, `/Api/`, `/API/`) often skip a path-keyed limiter; the bypass mechanism itself is the finding, not a load demonstration. CAPTCHA that is client-side only, not bound to session/action, reusable, or added only after N failures is bypassable by calling the API directly; prove with a bounded number of attempts on your own accounts. Respect lockout math: few passwords against many users, never lock real users out, and stop at the agreed attempt budget. A missing rate limit alone is rarely a finding; it becomes one chained to an oracle, a legacy entrance, or demonstrated credential success on a test account.

## False-positive killers

- Malformed-body 400/401 differences are layer ordering, not bypass — rerun well-formed.
- A 200 on another user's identity object with empty/redacted data is not takeover — show the durable effect.
- Response-manipulation "MFA bypass" without a server-accepted session is nothing.
- Username enumeration alone, without a chained credential or recovery path, is informational on most programs.
- Every claim needs the fresh-session test: from unauthenticated to authenticated-as-B (or B's credential changed) using only written steps.

## When blocked

Name the exact verifier behavior you cannot explain, then research the library/framework version's auth handling (changelog, security advisories, test suite). Change one dimension: entrance (legacy/mobile/API), representation (types, encodings), identity (unverified, revoked, cross-tenant), or flow order (skip, replay, reorder). If the entrance inventory itself is thin, return to [recon and surface expansion](recon-surface.md) — undiscovered login surfaces are the most common reason auth testing stalls.

**Field kit.** A proxy with manual replay is the center; JWT tooling for forging/cracking, browser automation to prove real navigation for redirect claims, and a controlled mailbox/domain plus callback listener for recovery and leak proofs. Disclosed OAuth/SAML research (PortSwigger, vendor advisories) supplies variants — each still needs acceptance proof on this build.
