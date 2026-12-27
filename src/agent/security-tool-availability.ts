import { accessSync, constants, readdirSync } from "node:fs";
import { delimiter, join } from "node:path";

export const SECURITY_TOOLS_PREFIX = "SECURITY TOOLS (local PATH)";

const RECOGNIZED_SECURITY_TOOLS = [
  "subfinder", "amass", "assetfinder", "findomain", "dnsx", "gau", "waybackurls", "bbot",
  "httpx", "nmap", "masscan", "naabu", "tlsx", "wafw00f", "whatweb",
  "katana", "gospider", "ffuf", "feroxbuster", "gobuster", "kr", "arjun",
  "nuclei", "dalfox", "sqlmap", "jwt_tool",
  "hashcat", "john", "hydra", "medusa",
  "semgrep", "gitleaks", "trufflehog",
  "jadx", "apktool", "ghidra", "radare2", "tshark", "mitmproxy", "caido-cli", "interactsh-client",
  "aws", "az", "gcloud", "kubectl", "trivy", "syft", "grype", "checkov", "jq",
  "nikto", "binwalk", "exiftool", "frida", "objection", "adb", "ghidriff",
  "bandit", "gosec", "tfsec", "codeql", "garak", "netexec",
] as const;

const TOOL_SUBSTITUTES: Readonly<Record<string, readonly string[]>> = {
  amass: ["subfinder", "assetfinder", "findomain"],
  assetfinder: ["subfinder"],
  findomain: ["subfinder"],
  masscan: ["nmap", "naabu"],
  naabu: ["nmap", "masscan"],
  feroxbuster: ["ffuf", "gobuster"],
  gobuster: ["ffuf", "feroxbuster"],
  gospider: ["katana"],
  medusa: ["hydra"],
  trufflehog: ["gitleaks"],
  whatweb: ["httpx"],
  bandit: ["semgrep"],
  gosec: ["semgrep"],
  tfsec: ["checkov"],
};

const CACHE_TTL_MS = 30_000;
let cachedBlock: { pathKey: string; block: string; at: number } | undefined;

function pathExtensions(): string[] {
  if (process.platform !== "win32") return [""];
  const raw = process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM";
  return ["", ...raw.split(";").map(ext => ext.trim()).filter(Boolean)];
}

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, process.platform === "win32" ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function collectPathBinaries(pathValue: string): Set<string> {
  const wanted = new Set<string>(RECOGNIZED_SECURITY_TOOLS);
  const found = new Set<string>();
  const exts = pathExtensions();
  for (const dir of pathValue.split(delimiter).filter(Boolean)) {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    const available = new Set(entries);
    for (const tool of wanted) {
      if (found.has(tool)) continue;
      for (const ext of exts) {
        const candidate = ext ? `${tool}${ext}` : tool;
        if (available.has(candidate) && isExecutable(join(dir, candidate))) {
          found.add(tool);
          break;
        }
      }
    }
  }
  return found;
}

export function renderSecurityToolsBlock(present: ReadonlySet<string>): string {
  const installed: string[] = [];
  const missing: string[] = [];
  for (const tool of RECOGNIZED_SECURITY_TOOLS) {
    if (present.has(tool)) {
      installed.push(tool);
      continue;
    }
    const substitute = TOOL_SUBSTITUTES[tool]?.find(alt => present.has(alt));
    missing.push(substitute ? `${tool} (use ${substitute})` : tool);
  }
  return [
    SECURITY_TOOLS_PREFIX,
    `Installed: ${installed.length ? installed.join(", ") : "none"}.`,
    ...(missing.length ? [`Missing: ${missing.join(", ")}.`] : []),
    "Check mcp.list for connected/configured MCPs (e.g. caido/burp/zap, gmail/mail, chrome/firefox, clai-rea) before CLIs or custom scripts; if an MCP fails because its tool/app is not running, start the tool first (e.g. Caido/caido-cli, Burp, ZAP) then connect/use the MCP.",
  ].join("\n");
}

export function localSecurityToolsBlock(pathValue = process.env.PATH ?? ""): string {
  const now = Date.now();
  if (cachedBlock && cachedBlock.pathKey === pathValue && now - cachedBlock.at < CACHE_TTL_MS) {
    return cachedBlock.block;
  }
  const block = renderSecurityToolsBlock(collectPathBinaries(pathValue));
  cachedBlock = { pathKey: pathValue, block, at: now };
  return block;
}

export function resetSecurityToolsCache(): void {
  cachedBlock = undefined;
}
