# Tooling by phase: what to run, when, and how to handle a missing tool

This is the equipment map for an engagement: which tool class belongs to which phase or situation, pacing and output hygiene, wordlists, wire/race/browser tooling, and how to handle a missing binary or an environmental block. The method lives in the phase guides; this file decides what you point at the target. Read it with [operations](operations.md) before Phase 0 of a substantial engagement. The canonical `/setup` installation table lives in [setup inventory](setup-inventory.md) so normal engagements skip install hints. During an engagement, check which tools in this guide are already installed (`SECURITY TOOLS (local PATH)` / `command -v`) and use them for structured approach, files, and outputs; install an individual missing tool when the current phase genuinely needs it (see [installing and vetting a missing tool](#installing-and-vetting-a-missing-tool)), but never assume `/setup` ran or bulk-install the full inventory (running full `/setup` is for the user).

## Ground rules

- **Tools generate hypotheses and oracles; they never deliver verdicts.** A scanner hit, template match or reflection is a lead until you reproduce it with your own controlled request ([evidence and closure](evidence-reporting.md)).
- **Exact control beats broad blast.** Use single-purpose request tools and the proxy for one endpoint; reserve broad scanners for breadth, never for the final word.
- **Verify before you promise.** `command -v <tool>`, `<tool> --version`, `<tool> --help` for the flags that exist on this build; never recall a flag from memory when help is one call away.
- **Program rules gate the tool, not only the target.** A scanner ban, "no automated scanning", or a rate limit you cannot honor drops you to targeted single requests or passive sources — record that decision. DAST/fuzzing, brute force, OOB callbacks, `dos`/`intrusive` tags and headless browsers need explicit written permission.
- **Keep output out of context.** Write scanner output to a file in the target folder (`-jsonl -o out.jsonl`), then read counts and top rows. Never cat a result file or a >100 KB JS bundle into context: grep with `-m`/`| head -20`, verify with `wc -l`, and batch-process large files with a script.
- **Rate discipline.** One host at a time; never run two scanners against the same host in parallel; stop and back off on 429/503; never raise the rate to meet a deadline.
- **An environmental failure is not a target signal** (missing binary or key, blocked egress, TLS interception, denied permission). Fix, install or hand off; do not retry the same command with other flags or hunt for a bypass.
- **Check MCPs before CLIs or scripts.** Run `mcp.list` upfront (and when a phase needs proxy history, mail/OTP like Gmail, browser automation, or binary RE) and use `mcp.enable`/`mcp.call`. If an MCP server fails because its underlying tool/app is not running (e.g. Caido/`caido-cli`, Burp, ZAP, browser), start the tool first, then reconnect/enable and use the MCP. Never hand-roll custom stdio/HTTP MCP clients or read `~/.clai/mcp-oauth/` directly when an MCP server exists or can be enabled.

## Phase 0 — setup

- **Recording proxy:** Burp/Caido (desktop or `caido-cli`)/ZAP where present, mitmproxy/mitmdump headless otherwise. Every CLI, browser and scanner request goes through it so the exchange is captured and replayable. When the proxy offers declarative rewrite rules or constrained tampering hooks, use them for systematic request/response manipulation with deterministic, logged diffs; keep the original exchange intact and record the rewritten provenance — rewritten requests are not target truth.
- **Browser:** Playwright with Chromium; storage state per role; request routing for stubs ([SPA recon](web-spa-recon.md)).
- **Callback listener:** self-hosted OAST/interactsh, a dnslog-class canary domain, or your own HTTP/DNS listener with a unique token per sink. Never a third-party OOB service the program forbids — it also leaks target hostnames.
- **Identification:** when the program requires a User-Agent or other identification header, set it explicitly, verify the effective value on the wire, keep it stable for the engagement, and record it with the test window so defenders can correlate your traffic.
- **Files and data:** scope and ledger, wordlists, payload references, `jq`, hashes of artifacts; confirm the listener is reachable from the target's egress if the program allows.
- Verify the phase's binaries and record versions in the ledger before the clock starts.

## Phase and situation → tools

| Phase / situation | Primary tools | Notes |
| --- | --- | --- |
| Scope and passive recon | curl/openssl against crt.sh, CT and passive-DNS APIs; subfinder/amass/assetfinder/findomain; dnsx; gau/waybackurls; bbot passive mode; whois/ASN lookups; archives | Passive first; combine at least two subdomain sources; CT absence is not proof a host does not exist |
| Active host and service recon | httpx (live probe, title, tech, TLS); nmap/masscan/naabu; tlsx or `openssl s_client` (SANs, versions); wafw00f; whatweb | Calibrate wildcard and catch-all first; pacing flags below |
| Content and parameter discovery | katana/gospider crawl; ffuf/feroxbuster/gobuster/kiterunner; arjun or manual param mining; derived wordlists first | Classify every response by status/size/hash/redirect; derived before generic |
| Template sweep | nuclei safe profile over a pinned offline template set (`-duc`, OOB off) | One named pass per run; hits are hypotheses; never update templates mid-engagement |
| SPA and JS recon | Chunk-map harvest script; Playwright route interception; source maps and specs | Method in [SPA recon](web-spa-recon.md); no bundle dumps in context |
| Manual web/API testing | curl + jq; proxy Repeater; two-session diff (Burp Autorize/AuthMatrix or offline diff); sqlmap only after manual confirmation; dalfox for XSS candidates; jwt_tool for JWT | Exact request and response per claim; [web and API](web-api.md) |
| Server-side, desync, races | Raw-wire client; barrier-synchronized race client; callback listener | See [wire and concurrency tooling](#wire-and-concurrency-tooling) |
| Credential testing | hashcat/john offline; hydra/medusa only with permission and a lockout probe | Targeted identities; stop at the agreed attempt budget |
| Source audit and CI | semgrep or CodeQL with seed-driven rules; gitleaks/trufflehog for secrets (redact); dependency and reachability analysis; REA/Ghidra for compiled artifacts | Static hits are leads; verify in a lab; "unexecuted" is not "safe" |
| Binary and RE | Ghidra headless, ghidriff for patch diffs, radare2, strings, binwalk, exiftool, objdump/readelf; pe-sieve/SysWhispers/API Monitor/Sysmon lab-only | [reverse engineering](reverse-malware.md) |
| Mobile | apktool, jadx, MobSF, Frida/Objection, adb; REA for shipped artifacts | Instrumentation is lab enablement, never the finding ([mobile](mobile-client.md)) |
| Network | nmap NSE, tshark/tcpdump, mitmproxy, NetExec/impacket-class in authorized labs, responder only in an isolated lab | [network](network-infra.md) |
| Cloud and containers | aws/az/gcloud/kubectl read-only verbs first; trivy/syft/grype; checkov/tfsec | Prove one capability read-only; never dump credential sets |
| AI, LLM and MCP | Chat API client; browser; canary documents and callbacks; MCP JSON-RPC (`initialize`, `tools/list`, `tools/call`, `resources/read`); garak/PyRIT baselines | [AI and agents](ai-agents.md); the broker-level effect decides |
| Evidence and report | Proxy export/HAR, replayable curl, sanitized captures, hashes | [evidence and closure](evidence-reporting.md) |

## Pacing flags

Set the rate from the program's limit, then translate it into each tool's own flag. A safe default when the limit is unknown is 1–2 requests/second per host with one request in flight.

| Tool | Pace with its own flags |
| --- | --- |
| nmap | `-T2` (quiet) or `-T3`, `--max-rate N`, `--max-retries 2` |
| masscan | `--rate N` |
| nuclei | `-rate-limit N -c N` (default 150 is too high for most programs; set it explicitly) |
| httpx | `-rl N -t N` |
| katana | `-rl N -c N` |
| ffuf | `-rate N -t N` |
| dalfox | `--rate-limit N --workers N` |
| sqlmap | `--delay=1/N --threads=1` |
| bbot | Fewer modules per scan; cap the spider; `--exclude-cdn` |

For any other tool stay at or below N requests/second per host, at most C in flight, and at least 1000/N ms between requests. Prefer passive and read-only checks.

## Wordlists and payload sources

- **Derived first:** names from JS, HTML, specs, schemas, observed traffic and framework conventions outperform generic lists and make less noise.
- **Curated buckets:** `common.txt` for content discovery, `api.txt` for API paths, `subdomains.txt` for vhost and DNS fuzzing, `params.txt` for parameter names (`?FUZZ=`).
- **Find installed lists before downloading:** `/usr/share/wordlists/`, `/opt/wordlists/`, `./wordlists/`, tool-bundled directories. If missing, install SecLists (packaged where available, or fetch the curated files) and record path and entry count in the ledger.
- **Exhaustion needs a real run:** see [operations](operations.md#cover-the-boundary-not-just-the-inventory) (≥50-entry curated API list, nested paths, parameter matrix, HTTP method matrix, docs/JS review).
- Payload references (PayloadsAllTheThings, HackTricks, PortSwigger Academy) shape probes; adapt them to the observed interpreter.

## Scanner discipline

- **Calibrate before discovery.** Request a certainly-nonexistent host, path and object; record the catch-all fingerprint and classify every result against it.
- **Template sweep.** Use the pinned offline template set with update checks disabled (`-duc`); leave OOB off unless a self-hosted server the program permits; narrow by severity and tags per pass; write JSONL to file. Useful pass menu: safe baseline (`-severity critical,high,medium -etags dos,intrusive,fts,brute-force`), quiet tech fingerprint (`-tags tech,favicon,waf -severity info,low`), exposed panels/files/configs (`-tags exposure,config,backup,files`), one technology or CVE (`-tags <tech>` or `-id <CVE>`), and DAST fuzzing (`-dast`) only with explicit permission. Exclude the dangerous families unless permitted: `dos`, `intrusive`, `fuzz`/`fts`, `brute-force`/`default-login`, `network` (bypasses the HTTP proxy), `headless`, `oast`. Never `-update-templates` to fix a missing-template error. Reproduce every hit manually before it becomes a finding, and record template or dependency failures as unavailable.
- **Recursive recon pipelines.** Passive mode (seeds only, no target packets) when scanners are banned or limits are tight; active-safe mode only when allowed; loud modules only with permission. Passive families include certificate/CT sources, passive-DNS and archive sources, ASN/IP enrichment and email-perimeter lookups; active-safe adds DNS resolution, takeover checks, TLS certificate and robots/security.txt reads, OAuth and GraphQL introspection, fingerprinting, reflected-parameter and retired-JS detection, and low-impact secret checks; param mining, virtual-host fuzzing, WAF/403 bypass modules, DNS brute force, port scans, fuzzers and template engines are loud (permission only). Skip runtime dependency installs; route events by scope distance — out-of-scope events are intel and are never probed.
- **Single-purpose tools for exact control** over one request; broad pipelines for breadth. When a tool's result and your manual paired control disagree, the control wins.

## Asset-inventory and scan platforms

Distributed platforms (ScopeSentry-class) are recon generators, not verdicts — treat platform findings as leads for manual reproduction, and follow the two-stage root-domain workflow and project/ID query rules in [recon and surface expansion](recon-surface.md#when-blocked-in-recon-research-the-next-step).

## Wire and concurrency tooling

- **Raw wire for framing.** curl and standard clients normalize malformed framing, duplicate Content-Length/Transfer-Encoding, odd line endings and pipelining, so they cannot test desync. Use a raw-wire client that sends exact bytes on one TCP/TLS connection: carrier request followed by a witness request on the same socket. Compare variants (CL.TE, TE.CL, obfuscated TE, dual CL, CL.0/TE.0) against baseline; allow an arbitrary Host on the smuggled request for internal vhost routing while the dialed target stays in scope.
- **Barrier-synchronized client for races.** Bash/Python thread loops start at different times and miss the window. Use last-byte-sync or single-packet H2 requests on one barrier: asymmetric fan-out (1–3 mutating plus 10–20 reads, capped), optional between-round reset or switch requests, re-establish the session between bursts, and read durable state back.
- **Missing capability is a blocked hypothesis.** If the wire, race, browser or human-observation capability is unavailable, first try the available automated alternative (headless browser, DOM/source analysis, callbacks, screenshots, console/network capture, alternate oracle); if none can observe the effect, record it blocked/needs-human verification with the exact missing capability and human step — never as a negative or "not vulnerable" — and do not emulate it sequentially and call the surface tested.

## Stored traffic reuse

When capture exists, search stored traffic before sending a request: reuse recorded responses and compare paired identities offline before re-probing. Import or export captures as HAR 1.2 from browser DevTools or an external proxy, and replay a selected exchange through the recording proxy when a fresh capture is needed. Search is host-scoped; full-text search finds secrets, errors and internal names; blobs and WebSocket/SSE streams come from the store instead of being re-issued. Passive signal queries (dirty-state mutation, timing anomaly, proxy stack, reflected parameters, weak JWTs, CORS, access gaps) point at where a fresh probe is worth its packets.

## Browser automation

Playwright (CLI or library) for the post-login shell with route stubs, client-side gates, CORS/CSRF/postMessage proofs, DOM XSS, per-role storage state, request mocking, and traces or video as evidence. The CLI workflow is `open`/`goto` → `snapshot` → act on element refs (`click e15`, `fill e5 ... --submit`, `type`, `press`) → `screenshot` when a visual is needed; tabs, storage (cookies/localStorage), network routing and DevTools inspection are built in, and `--raw` returns machine-readable values for scripts. Verify the runtime first (`npx --no-install playwright --version`, or the preinstalled CLI) and do not install global packages in a restricted runtime. Keep one named session per role, persist storage state to reuse a login, and drive routes directly (hash and history routers) as well as through UI triggers. Record every outbound request and use snapshots instead of pasting page text. Not for bulk fuzzing: one request per experiment. If no browser runtime is available, try an available headless browser or CLI alternative; if none exists, record browser-execution proofs (XSS, CSRF, DOM, postMessage) as blocked/needs-human verification with the exact payload and observation step — never as a negative.

## Installing and vetting a missing tool

- **Check first:** `command -v`, `--version`, the package manager and the language toolchain. Prefer what is installed; if the runtime forbids installs, record the gap and use an available equivalent or a manual method.
- **Install by type:** package manager for packaged tools (whatweb, hydra, medusa, binwalk, radare2, apktool, gitleaks, exiftool); `go install ...@latest` for Go tools (ProjectDiscovery family, naabu, dalfox, trufflehog, amass, kiterunner); `pipx` or a venv for Python tools (semgrep, arjun, bbot, jwt_tool); cargo or a release binary for Rust and standalone tools (feroxbuster).
- **Downloaded code is untrusted input** — exploits, PoCs, scripts, packages. State the exact URL and purpose before fetching; after download compute SHA-256, check any blocklist, read the code (network destinations, files read or written, keys and env access, obfuscation, eval, further downloads) and run only what reviews clean, only against in-scope targets. Never pipe remote content into a shell; never retry a rejected download by another route or mirror; never read or print platform keys, credential stores or database connection strings.
- **Operator handoff for a real environment block:** stop after the first failure, do not retry flags or hunt alternatives; ask for one exact copy-pastable command per request and what to paste back, park the surface blocked with its prerequisite, and continue other work ([operations](operations.md)).

## Tool inventory (the /setup list)

Moved to [setup inventory](setup-inventory.md) (all categories, install hints, and OS platform rules for `/setup`). Running the full `/setup` sweep is for the user — during engagements, check already-installed tools on PATH and install only an individual missing tool when needed (do not read or bulk-install the full inventory).
