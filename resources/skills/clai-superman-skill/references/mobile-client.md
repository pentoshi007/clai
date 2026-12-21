# Android, iOS and desktop clients

Use for mobile/desktop security assessments and shipped artifacts. Separate client-local guarantees from backend enforcement and analysis-environment limitations. OWASP MASVS describes controls; MASTG supplies testing procedures. Consult current platform behavior for the target OS/SDK rather than applying legacy advice unchanged. The pro workflow is runtime-first: drive the real app, watch real traffic, then reverse only what traffic cannot explain.

## Establish the exact artifact and environment

Record package/bundle ID, version/build, artifact hash, signing identity, architecture, minimum/target SDK or OS, distribution channel and relevant entitlements/permissions. Verify which device/emulator, profile and app instance the tools address. Preserve an original copy and analyze a working copy.

Map app -> OS/IPC -> local storage/key service -> network/backend -> third-party SDKs. Discover normal workflows and deep links, background services, local HTTP/IPC endpoints, extensions, notifications, update and recovery paths. Include native libraries, JavaScript bridges and WebViews. Backend APIs belong in [web and API](web-api.md), not just the mobile checklist.

Use available artifact-analysis tooling when appropriate. In clai, check REA availability and enable its shipped-artifact workflow when it applies; do not make REA a hard dependency, and do not send ordinary source repositories to a binary-analysis workflow. Otherwise choose installed unpackers, disassemblers, decompilers and instrumentation suited to the artifact.

## The runtime-first workflow

1. **Install the original build.** Exercise every workflow as each role while proxying traffic. Most mobile findings are backend findings discovered through the client.
2. **Static pass targeted, not total.** Decompile/unpack; mine endpoints, base URLs per environment (staging hosts in prod builds), secrets classified by privilege, deep-link schemes, exported components, crypto/storage code, third-party SDK inventory with versions.
3. **Instrument to see, not to conclude.** Runtime instrumentation (Frida/Objection-class) reveals crypto inputs/outputs, storage writes, IPC, and pinning behavior. Anything proven only under instrumentation (hooks, patched checks, root) must be re-stated under the real attacker model: what can a non-root attacker, a malicious app, or a network attacker actually do?
4. **Attack the IPC surface.** Other apps are the attacker. Test exported components, deep links, providers, and bridges with a controlled second app.
5. **Close through the backend.** Client bugs that cross a server boundary get full [web and API](web-api.md) proof; client-local bugs get device-model proof.

## Android hypotheses

| Surface | Questions that distinguish a bug | Evidence to seek |
| --- | --- | --- |
| Exported activities/services/receivers/providers | Can a different unprivileged app invoke sensitive behavior? Are permissions and caller identity checked at the right stage? | Controlled second-app/IPC invocation, actual permission context and consequence |
| Intents/deep links/app links | Can URI parsing, link ownership, task behavior or nested intent forwarding cross trust? | Complete entry -> transformation -> privileged action trace on the supported OS |
| Content/file providers and URI grants | Can caller-supplied path/URI or grant lifetime expose unintended files or objects? | Own sentinel accessed beyond intended scope; distinguish temporary grant from general access |
| PendingIntent and callbacks | Can another party modify, replay or redirect a privileged pending operation? | Concrete creator/recipient privileges, mutability and accepted altered action |
| WebView/JS bridges | Which origins can load, navigate and call native methods? Are messages origin/caller-bound? | Harmless untrusted content invoking a privileged bridge, not merely JavaScript enabled |
| Storage/backup/logs/clipboard/notifications | What lower-privilege or physical attacker can obtain sensitive state? | Non-root threat-model access or explicitly labeled rooted-device scenario |
| Keystore and local authentication | Is authentication cryptographically bound to key use and sensitive action? | Show the action succeeds under the actual attacker model, not only UI bypass |
| Network and signing/update | Is trust validation correct? Can a less-trusted update/plugin become code? | Original release behavior and artifact trust chain, not behavior created only by analyst patching |

Deeper Android checks elites run: intent redirection and nested-intent forwarding into non-exported components; deep-link domain verification gaps (App Links autoVerify failures) letting another app claim the link; tapjacking/overlay relevance for sensitive screens on supported versions; accessibility/IME data exposure context; native library inventory for known-vulnerable components with reachability; backup rules (allowBackup content included in device/cloud backups); screenshot/screen-recording protection on truly sensitive views as defense-in-depth; root detection as a speed bump, never a finding by itself.

Certificate pinning: note its presence and failure behavior (fail-closed vs fallback). Bypassing pinning on your test device is an analysis technique. The finding, if any, is what the network attacker gains — usually nothing beyond what TLS already gives, unless custom trust (any-cert, hostname-off) exists in the original build. Test custom TrustManager/HostnameVerifier code paths and network-security-config cleartext/debug overrides shipped in release.

Manifest flags, exported components and embedded strings are leads. Export can be intentional; a browser API key may be public; use of a weak primitive may protect non-security data. Trace reachability and impact before reporting.

## iOS hypotheses

Inspect entitlements, keychain accessibility/access groups, data protection classes, app groups/extensions, URL schemes/universal links, pasteboard/shares, WebViews/message handlers, network trust, local auth and update/signing assumptions. Check where OS-managed identity ends and app-supplied data begins.

Deeper iOS checks: universal-link association and mode (another app claiming the scheme/link), keychain items surviving uninstall or shared via access groups with broader apps, extensions (widgets, share, keyboard) holding weaker storage/auth, custom URL scheme invoked actions without confirmation, WKWebView file/message-handler bridges, ATS exceptions shipped in release, biometric fallback and keychain `WhenUnlocked` vs `AfterFirstUnlock` choices against the data's sensitivity, clipboard/sniffing and notification content under lock-screen models.

Validate access on the relevant OS, lock state and device class. A jailbroken device can observe data that the supported production attacker cannot; report that precondition explicitly. A missing resilience technique or successful hook is not automatically an exploitable vulnerability.

## Desktop/Electron/Tauri and local services

Map renderer/web content -> preload/bridge -> privileged main process/plugin -> OS. Inspect navigation/window creation, sandbox/context isolation, Node exposure, IPC method permissions and sender/origin binding, custom protocols, file handlers, extensions and local service authentication.

For each IPC operation ask: who can call it, what input controls path/command/URL, what validation survives serialization, and whose authority executes it? Origin checks on the main window may not cover newly opened windows, custom schemes, frames or forwarded messages. Bridge exposure alone is not exploitation; show a lower-trust caller reaching a sensitive primitive. Elites also test: deep-link/custom-protocol argument injection into the main process, second-instance forwarding, auto-update downgrade and signature verification on every platform artifact, local HTTP/WebSocket helper services bound without auth (any website or local app becomes the attacker), and privileged helpers installed by the app.

Trace updater and installer trust: signer, artifact integrity, channel selection, rollback, writable staging paths, extraction, privilege elevation and restart behavior. A TLS URL alone is not the whole update guarantee. Use controlled artifacts; never ship a malicious update to users.

## Acquisition and static pipeline (when all you have is a store listing)

When the engagement starts from an org name rather than an artifact: inventory every app under the developer account (plus brand permutations for multi-brand groups), acquire builds from store/mirror sources, and handle split/bundled packages (extract all splits before decompiling). Then run the fast static pass before runtime work:

1. **Decompile/unpack** and mine: base URLs per environment (staging hosts in production builds are findings-grade recon), endpoint inventories, deep-link schemes, exported components, and third-party SDKs with versions.
2. **Secret-pattern grep** across strings/resources with a broad catalog (cloud keys, tokens, private keys, Firebase-style configs). Classify each hit by privilege; validate capability read-only ([cloud and platforms](cloud-platform.md)) — browser-public keys are not secrets until they grant something.
3. **Config inspection:** Firebase/cloud configs (test public database/storage rules with your own objects), pinned-certificate extraction (SANs reveal internal API hosts — feed [recon](recon-surface.md)), network-security config (cleartext exceptions, user-CA trust), and backup rules.
4. **Manifest/entitlements:** exported components, permission scope, shared keychain groups, URL schemes and universal-link associations (test scheme handling with hostile parameters; check AASA validity and scheme fallback).

**Offline artifact surface extraction.** Run a deterministic, offline extractor before manual decompilation: merge split APKs and bundles (`.apks`, `.xapk`, `.apkm`) and record package, version, SDK range, debuggable/backup/cleartext flags, shared user ID, task affinity and launch mode (task-hijacking review), custom permission protection levels (a `normal` permission is reachable by any app), exported components with their intent filters and effective exported state, App Link `autoVerify` claims (verify the real state on device with `pm get-app-links`), FileProvider paths (flag `root-path` and broad paths), backup rules, signing schemes and debug certificates, framework markers (Flutter/React Native/Cordova/Unity choose which artifact to read), network-security config, hosts, and redacted secret previews with hashes. Never execute package code during extraction and never print raw secret values.

On device, record controls (pinning, root detection, integrity or debugger checks) instead of bypassing them; root exists only on `userdebug`/`eng` images (`adb shell su 0`), a production `user` image limits storage inspection to debuggable builds via `run-as`, and split installs use `adb install-multiple` with every split so the installed build matches the analyzed one.

**Device evidence commands.** Check caller identity (`adb shell id -u`) before every device cell: plain `adb shell` is uid 2000 (`shell`), a root launch proves only root access and is recorded separately, and app-uid access uses `su 2000` only when it is already available. Verify the installed build by hashing every `pm path` entry against the analyzed artifact and reading `dumpsys package` for version flags. Drive exported components and deep links with `am start -W -n/-a/-d`, `am startservice`, `am broadcast`, then confirm foreground state with `dumpsys activity activities` and crash evidence with `logcat -d -b crash`. Probe providers with `content query/read --uri` (projection and encoded-path traversal payloads, e.g. `..%2F..%2Fshared_prefs%2F...`, against your own app). Capture logs time-bounded from the app's pid (`pidof`, `logcat -d -t`) and mask secret values before storing; never collect a whole-device bugreport. Read storage through `run-as` or root by class (`shared_prefs`, `files`, `databases`, external dir), masking values and naming the actual reader in the finding. WebView debugging is visible as a `webview_devtools_remote_<pid>` socket (`dumpsys activity top`, `/proc/net/unix`) that can be forwarded to loopback for inspection. Frida scripts observe only — never change the result of a trust, pinning, root, emulator, integrity or debugger check.

**App traffic capture conditions.** App traffic is capturable only when the build trusts a user-installed CA (`trust_user_certs` in the network-security config, a debuggable build with `debug_trust_user_certs`, or target SDK 23 or lower), the device already routes through the agreed proxy, and the engagement CA is installed as a user certificate — never write to the system trust store and never point the device at an unapproved proxy. When the connection fails, the app log separates the causes: `Trust anchor for certification path not found` means the build does not trust the CA; `Certificate pinning failure` means it pins. Either ends the attempt: record the control and fall back to replaying the request from the workstation, noting that capture is unavailable. Every new endpoint seen in app traffic is registered (normalized `scheme://host[:port]/path`, userinfo/query/fragment stripped, method and visible params recorded), and every observed method on the same URL is tested before that route is closed.

Only then go runtime: proxy the unmodified app through every workflow, and instrument (pinning bypass is lab enablement, never the finding) to observe crypto/storage/IPC the traffic cannot explain. iOS specifics: ATS exceptions (including WebView-specific ones), distribution channel deciding whether decryption is even needed, and Swift-aware tooling when class dumps come up empty.

## Dynamic proof without confusing the threat model

Observe original behavior first. Interception, pinning bypass, hooks, repackaging and debug builds can help inspect internal paths but may remove the very control being assessed. Keep analyst-created capabilities separate from attacker capabilities. Reproduce the security effect in an unmodified supported configuration, or clearly state that the conclusion is limited to the instrumented build.

Use test accounts, canary files and an isolated device/profile. Avoid logging real tokens, accessing unrelated apps' data or retaining personal device captures. A finding should name package/build, OS, caller capability, trigger, observed boundary crossing, relevant logs/traces and cleanup.

Secrets handling: hardcoded keys are classified by what they unlock (public client ID vs cloud credential vs signing key), proven by minimum capability check under scope. Obfuscation/encryption with keys in the binary is a speed bump; report the reachable capability, not the algorithm.

## Variant and regression paths

After a confirmed component/bridge bug examine sibling components, equivalent methods, background paths, URI variants, secondary windows and shared libraries. Compare debug/release, upgrade/new install and supported OS differences when they change enforcement.

Retest legitimate flows and the exact lower-trust caller after remediation. Mark unavailable physical devices, entitlements, hardware-backed key behavior and backend roles as gaps. Emulator success or failure does not cover all supported devices.

## When blocked on mobile: research the next step

Mobile stalls cluster in three places. Traffic invisible: research the exact pinning/trust stack (OkHttp/Conscrypt/Cronet/WebView, Flutter and React Native runtimes hide endpoints and pinning differently — Flutter apps need runtime-aware interception approaches, and modern Android restricts user-CA trust, so plan device/lab CA strategies explicitly); current instrumentation tooling (Frida/Objection-class) and its detection countermeasures, since multi-layer Frida/root detection is now common — treat detection bypass as lab enablement, never as the finding. Static analysis opaque: look for packers/obfuscators by name and research their unpacking approaches, native library boundaries, and bridge surfaces. Backend behavior unclear: stop reversing and test the API directly with [web and API](web-api.md) using client-extracted requests. Record the OS/build/instrumentation envelope for every result; an emulator-only success stays an emulator-only claim.

**Field kit.** Static frameworks (MobSF-class) and decompilers (jadx/apktool-class) for triage and endpoint mining; runtime instrumentation (Frida, Objection-class) for traffic enablement and behavior proof; interception proxies shared with the web workflow. MASTG test cases give per-control procedures; verify each against the exact OS/build. Automation finds candidates; the lower-trust-caller proof on the original build decides findings.

**Signature moves practitioners try early:** proxy the unmodified app through every workflow before decompiling anything; pull the endpoint and base-URL list from strings/JS bridges in minutes; test exported components with a hello-world second app; open every deep link with hostile parameters; read backup/storage rules for the sensitive screens; only then instrument (pinning and detection bypass are lab keys, not findings).

## Research shelf (open these when stuck)

- [OWASP MASTG and MASVS](https://mas.owasp.org/) — per-control test procedures for Android and iOS.
- [Frida](https://frida.re/) and [Objection](https://github.com/sensepost/objection) — instrumentation method and current platform support.
- [MobSF](https://github.com/MobSF/Mobile-Security-Framework-MobSF) — static/dynamic triage method.
- Platform primary docs (Android manifest/IPC, iOS entitlements/keychain) for the exact OS version.
