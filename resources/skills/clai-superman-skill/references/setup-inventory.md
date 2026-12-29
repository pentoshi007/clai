# Tool inventory (the /setup list)

`/setup` sends this list to the agent: check every tool that applies to this machine's OS and architecture, install the missing ones, update outdated ones with the same package manager, verify each runs, and skip anything unavailable for this platform instead of forcing it. Install hints are starting points — prefer the system package manager, then the language toolchain, then a verified release binary. Running the **full `/setup` sweep** is for the user: during normal engagements do not assume `/setup` was run and do not bulk-install this list — check which tools are already available on PATH (`SECURITY TOOLS (local PATH)` / `command -v`), use them per [tooling by phase](tooling-by-phase.md), and install only an individual missing tool when the current phase genuinely needs it.

## Recon, hosts, DNS and web

| Tool | Use | Install / platform |
| --- | --- | --- |
| curl | HTTP requests, CT/passive-DNS APIs, replay | system package (Linux/macOS/Windows) |
| openssl | TLS inspection, SANs, certificates | system package (Linux/macOS/Windows) |
| jq | JSON filtering for APIs and scanner output | system package (Linux/macOS/Windows) |
| whois | IP allocation and ownership lookup | system package (Linux/macOS/Windows) |
| dig / nslookup | DNS queries | dnsutils / bind-utils (Linux/macOS/Windows) |
| subfinder | passive subdomain enumeration | `go install github.com/projectdiscovery/subfinder/v2/cmd/subfinder@latest` |
| amass | multi-source subdomain enumeration | `go install github.com/owasp-amass/amass/v4/...@master`; package on Linux |
| assetfinder | passive subdomain sources | `go install github.com/tomnomnom/assetfinder@latest` |
| findomain | passive subdomain enumeration | release binary; cargo |
| dnsx | DNS resolution and probing | `go install github.com/projectdiscovery/dnsx/cmd/dnsx@latest` |
| tlsx | TLS certificate and SAN enumeration | `go install github.com/projectdiscovery/tlsx/cmd/tlsx@latest` |
| gau | archived URLs (Wayback, Common Crawl) | `go install github.com/lc/gau/v2/cmd/gau@latest` |
| waybackurls | Wayback URL fetch | `go install github.com/tomnomnom/waybackurls@latest` |
| httpx | live host probing, title, tech, TLS | `go install github.com/projectdiscovery/httpx/cmd/httpx@latest` |
| katana | web crawling | `go install github.com/projectdiscovery/katana/cmd/katana@latest` |
| gospider | web crawling | `go install github.com/jaeles-project/gospider@latest` |
| bbot | recursive recon event graph | `pipx install bbot` |
| nmap | port/service scan, NSE | system package (Linux/macOS/Windows) |
| masscan | high-speed port scan | package (Linux/macOS) |
| naabu | fast port scan | `go install github.com/projectdiscovery/naabu/v2/cmd/naabu@latest` |
| whatweb | web technology fingerprint | package (Linux/macOS; Ruby) |
| wafw00f | WAF fingerprint | `pipx install wafw00f` |
| nikto | web server scanner | package (Linux/macOS) |
| nuclei | template scanning | `go install github.com/projectdiscovery/nuclei/v3/cmd/nuclei@latest` |
| ffuf | content and parameter fuzzing | `go install github.com/ffuf/ffuf/v2@latest`; package |
| feroxbuster | recursive content discovery | package, cargo, or release binary (Linux/macOS) |
| gobuster | content, DNS and vhost brute force | `go install github.com/OJ/gobuster/v3@latest`; package |
| kiterunner | API path brute force | `go install github.com/assetnote/kiterunner/cmd/kiterunner@latest` |
| arjun | HTTP parameter discovery | `pipx install arjun` |
| tshark / tcpdump | packet capture analysis | system package / Wireshark (Linux/macOS/Windows) |
| mitmproxy (mitmdump) | recording proxy | `pipx install mitmproxy` |
| Burp Suite / Caido / ZAP | manual proxy and Repeater | desktop apps; ZAP packaged on Linux/macOS/Windows |
| `caido-cli` | headless Caido proxy/server (pairs with web UI or Caido MCP) | Kali `sudo apt install caido-cli`; standalone binary from `caido.download/releases/latest` |
| Playwright (+ Chromium) | browser automation | `npm i -D playwright && npx playwright install chromium`; pip |
| SecLists wordlists | curated common/api/subdomain/param lists | clone or fetch from github.com/danielmiessler/SecLists |

## Web, API, auth and callbacks

| Tool | Use | Install / platform |
| --- | --- | --- |
| sqlmap | SQL injection automation after manual confirmation | `pipx install sqlmap`; package |
| dalfox | XSS candidate scanning | `go install github.com/hahwul/dalfox/v2@latest` |
| jwt_tool | JWT forging and cracking | clone github.com/ticarpi/jwt_tool plus its requirements |
| hydra | online password testing (authorized, lockout-aware) | package (Linux/macOS) |
| medusa | online password testing | package (Linux/macOS) |
| hashcat | offline hash cracking | package (Linux/macOS/Windows) |
| john | offline hash cracking | package (Linux/macOS/Windows) |
| interactsh-client or self-hosted OAST/dnslog | callback proof | `go install github.com/projectdiscovery/interactsh/cmd/interactsh-client@latest`; or own listener |

## Source, CI and supply chain

| Tool | Use | Install / platform |
| --- | --- | --- |
| semgrep | pattern and taint static analysis | `pipx install semgrep`; package |
| CodeQL | dataflow queries | GitHub release bundle; per-language databases |
| gitleaks | secret scanning in git history | package or release binary |
| trufflehog | secret scanning | release binary (Go tool with replace directives cannot `go install`) |
| trivy | container, dependency and IaC scanning | package or release binary |
| syft / grype | SBOM and vulnerability scanning | package or release binary |
| checkov / tfsec | IaC policy scanning | `pipx install checkov`; package tfsec |
| bandit / gosec | language linters | `pipx install bandit`; `go install github.com/securego/gosec/v2/cmd/gosec@latest` |

## Reverse engineering, mobile and host analysis

| Tool | Use | Install / platform |
| --- | --- | --- |
| Ghidra (`analyzeHeadless`) | decompilation and analysis | release bundle (Java required); optional REA engine |
| ghidriff | Ghidra patch diffing | `pipx install ghidriff` (needs Ghidra and Java) |
| radare2 / r2 | disassembly | package or release binary |
| binwalk | firmware and image extraction | package (Linux/macOS) |
| strings / objdump / readelf | ELF and binary inspection | binutils (Linux), llvm tools (macOS) |
| exiftool | document and image metadata | package (Linux/macOS/Windows) |
| apktool | APK unpack and repack | package or release binary |
| jadx | Android decompiler | package or release binary |
| MobSF | mobile static/dynamic triage | Docker or pip |
| Frida (frida-tools) | runtime instrumentation | `pipx install frida-tools` |
| Objection | Frida-based mobile toolkit | `pipx install objection` |
| adb | Android device bridge | `android-tools-adb` / `android-platform-tools` |
| pe-sieve | in-memory hook survey (Windows lab) | release binary (Windows only) |
| SysWhispers3 | syscall stub generation (Windows lab) | clone plus Python (Windows lab) |
| API Monitor | dynamic API observation (Windows lab) | manual download (Windows only) |
| Sysmon | endpoint telemetry baseline (Windows lab) | Microsoft Sysinternals (Windows only) |
| windbg / IDA / Binary Ninja | kernel and static RE | manual/commercial (Windows-centric) |

## Cloud, containers, AI and lab-only red team

| Tool | Use | Install / platform |
| --- | --- | --- |
| aws / az / gcloud | cloud CLIs | vendor installers; `pipx install awscli` |
| kubectl | Kubernetes API access | release binary; package |
| garak | LLM probe baseline | `pipx install garak` |
| PyRIT | multi-turn AI attack campaigns | `pip install pyrit` |
| NetExec / impacket | AD and remote protocol testing | `pipx install netexec`; `pipx install impacket` |
| Responder | LLMNR/NBT-NS/mDNS poisoning (isolated lab only) | clone lgandx/Responder |
| Atomic Red Team / CALDERA | technique tests and emulation chains | clone / Docker |

**Platform rules for `/setup`:** Windows-only tools (pe-sieve, SysWhispers3, API Monitor, Sysmon, windbg) are skipped on non-Windows machines unless a lab VM is available; mobile-device tools need an attached device or emulator; Burp and Caido desktop need a licensed desktop install (`caido-cli` runs headless on Linux/macOS/Windows/Docker without a desktop GUI); `masscan`, `whatweb`, `binwalk` and `feroxbuster` may be missing from Windows package managers. Skip anything the OS, architecture or host policy does not support and record it as skipped. Update tools with the same manager that installed them (`go install ...@latest`, `pipx upgrade`, `brew upgrade`, system package upgrade, or a fresh verified release binary).
