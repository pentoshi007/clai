# Verification failures

Cloudflare does not support automated browsers for solving production challenges. A normal headed window, the correct login and a human click while attached do not guarantee acceptance. Do not automate a solve, replay a token, call a solver, swap identities, rotate proxies or alter browser fingerprints. Distinguish a Turnstile widget, a full-page challenge, Google reCAPTCHA, and application MFA. A 403 alone does not identify a provider.

## Diagnose without another submission

1. In your own pinned tab only, note the site hostname, UTC time, step (navigation, sign-in, sign-up, MFA, or submit), provider, visible error text/code and Ray ID if shown. Note whether there was an existing login and whether the problem also occurs manually **after detaching**. Report missing evidence as unknown. Never collect tokens, headers, cookies, form values, full URLs, unrelated tabs, or raw HARs.
2. Inspect only redacted diagnostics. Filter `agent-browser --session NAME errors` and `console` locally before returning output; e.g. on Unix pipe to `grep -Eio 'Turnstile[^0-9]{0,25}[0-9]{6}|ERR_BLOCKED_BY_CLIENT|BAD_CAPTCHA_RESPONSE' | head`. For owned applications log only the widget `error-callback` code and server Siteverify `error-codes`. Do not log the response token. Separate documentation examples from observed codes.
3. Check Chrome version, default profile path and agent-browser version. Run `clai browser doctor`. A cloud host, different OS user or isolated browser does not inherit a desktop sign-in. Check whether the browser's host uses a VPN, system or extension proxy, script blocker, network filter or stale cache. Do not change them on the user's behalf. Compare UTC and a fresh trusted server Date header; on Ubuntu check `timedatectl status`; on Mac check automatic date and time. Clock skew also breaks authenticator codes.
4. Confirm JavaScript and site permissions. Inspect DevTools Network on the affected page for script/frame blocks, failed DNS/TLS or CSP violations. A successful HTTP download of `https://challenges.cloudflare.com/turnstile/v0/api.js` only proves reachability from that host, not execution in the browser. For owned pages check `script-src` and `frame-src` for `https://challenges.cloudflare.com` rather than weakening the whole CSP. Test a suspected extension only by user action on that site. Do not disable protection globally. An isolated Private Access Token 401 is not a failure if verification succeeds.

| Observed Turnstile result | Interpretation and next action |
| --- | --- |
| `110100`, `110110`, `400020`, `400070` | Site owner: check missing, invalid or disabled sitekey. |
| `110200`, `400021` | Owner: authorize the hostname or correct the script region/domain. |
| `110600`, `110620` | Timed-out challenge or interaction. Check time and background throttling. |
| `200100` | Check device clock and intermediary caching. |
| `200500` | Iframe failed to load. Check content blocking, CSP and network. |
| `300xxx`, `600xxx` | Generic challenge failure, not evidence of a specific extension, IP or credential issue. Detach and hand off. |
| Server `timeout-or-duplicate` | Owner: validate each fresh token once, within five minutes. Never retry a spent token. |

## Owned test environment only

First confirm ownership and find the actual widget and server validator. If there is no identified site or repository, ask for it at the end; never infer ownership from access to an account. In its isolated automated test configuration only, map both settings to the site's real variable names. The test runner must explicitly select test mode, never default to test if a variable is unset. Do not modify production keys, the Cloudflare account, third-party pages or shared deployment settings.

```dotenv
TURNSTILE_SITEKEY=1x00000000000000000000AA
TURNSTILE_SECRET_KEY=1x0000000000000000000000000000000AA
```

Expose only the sitekey to the widget. Keep Siteverify enabled on the server. Check success, rejection (visible sitekey `2x00000000000000000000AB` or server failure secret `2x0000000000000000000000000000000AA`), duplicate (`3x0000000000000000000000000000000AA` server secret) and missing responses. Reject dummy keys and missing real keys in deployment validation. Dummy tokens and real keys do not mix. Dummy success reports `example.com` without action/cdata; do not remove production hostname or action checks. Test keys do not control a separate WAF challenge.

## Third-party or production handoff

Leave the tab open, detach only your session, and give these steps: use the normal signed-in desktop profile without automation attached; navigate directly to the official site, check account and submission status, and complete the site's native verification and MFA manually. For a repeated failure send the site owner the time, sanitized error and Ray ID. Do not retry registration if the account may already exist. On confirmation, reattach in a new verified tab and check an authorized signed-in indicator, not a cookie. If unavailable, use only an official supported API and separate user-approved authorization for the task, or report exactly what remains manual.

[Browser support](https://developers.cloudflare.com/cloudflare-challenges/reference/supported-browsers/) · [Error codes](https://developers.cloudflare.com/turnstile/troubleshooting/client-side-errors/error-codes/) · [Test credentials](https://developers.cloudflare.com/turnstile/troubleshooting/testing/)