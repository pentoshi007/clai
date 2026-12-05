import net from "node:net";
import { domainToASCII } from "node:url";

const loopbackNames = new Set(["localhost", "localhost.localdomain", "ip6-localhost", "ip6-loopback"]);

function canonicalIp(address: string): string {
  if (net.isIPv4(address)) return address;
  if (!net.isIPv6(address)) return "";
  const [host, zone] = address.split("%");
  const ipv6 = new URL(`http://[${host}]`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(ipv6);
  if (!mapped) return zone === undefined ? ipv6 : `${ipv6}%${zone}`;
  const high = Number.parseInt(mapped[1]!, 16);
  const low = Number.parseInt(mapped[2]!, 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join(".");
}

function canonicalSubnet(address: string, suffix: string): string {
  if (!/^\d{1,3}$/.test(suffix) || address.includes("%")) return "";
  const prefix = Number(suffix);
  const host = canonicalIp(address);
  if (net.isIPv4(address) && prefix <= 32) return `${host}/${prefix}`;
  if (!net.isIPv6(address) || prefix > 128) return "";
  if (net.isIPv6(host)) return `${host}/${prefix}`;
  return prefix >= 96 ? `${host}/${prefix - 96}` : "";
}

function validPort(port: string | undefined): boolean {
  return port === undefined || (Number(port) >= 1 && Number(port) <= 65_535);
}

function canonicalHost(value: string): string {
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(value);
  const ip = canonicalIp(bracketed?.[1] ?? value);
  if (ip) return validPort(bracketed?.[2]) ? ip : "";
  const port = /:(\d+)$/.exec(value);
  if (!validPort(port?.[1])) return "";
  const host = value.slice(0, port?.index ?? value.length).replace(/\.$/, "");
  if (!/^[\p{L}\p{N}\p{M}_.\-]+$/u.test(host)) return "";
  const ascii = domainToASCII(host).toLowerCase();
  if (net.isIP(ascii) && !net.isIP(host)) return "";
  const labels = ascii.split(".");
  return ascii.length <= 253 && labels.every((label) => /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/.test(label)) ? ascii : "";
}

export function normalizeScopeTarget(target: string): string {
  const value = target.trim();
  if (/^https?:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      return validPort(url.port || undefined) ? canonicalHost(url.hostname) : "";
    } catch {
      return "";
    }
  }
  const [host = "", suffix] = value.split("/", 2);
  const address = host.replace(/^\[|\]$/g, "");
  if (suffix !== undefined && net.isIP(address)) {
    return value === `${host}/${suffix}` ? canonicalSubnet(address, suffix) : "";
  }
  if (suffix !== undefined && /^\d+$/.test(suffix)) return "";
  return canonicalHost(host.split(/[?#]/, 1)[0]!);
}

function normalizeScopeRule(rule: string): string {
  const text = rule.trim();
  if (text.startsWith("=")) {
    const host = normalizeScopeTarget(text.slice(1));
    return host && !host.includes("/") ? `=${host}` : "";
  }
  if (!text.startsWith("*.")) return normalizeScopeTarget(text);
  const host = text.slice(2);
  const normalized = canonicalHost(host);
  return normalized.includes(".") && !net.isIP(normalized) && !host.includes(":") ? `*.${normalized}` : "";
}

export function normalizeScopeRules(targets: readonly unknown[]): string[] {
  const normalized = new Set<string>();
  for (const target of targets) {
    if (typeof target !== "string") throw new Error("Invalid target: expected a host or CIDR");
    if (!target.trim()) continue;
    const entry = normalizeScopeRule(target);
    if (!entry) throw new Error(`Invalid target: ${JSON.stringify(target)}`);
    normalized.add(entry);
  }
  return [...normalized];
}

export function isLoopbackScopeTarget(target: string): boolean {
  const host = normalizeScopeTarget(target);
  return loopbackNames.has(host) || host === "::1" || net.isIPv4(host) && host.startsWith("127.");
}

export function isAddressScopeRule(rule: string): boolean {
  const target = normalizeScopeRule(rule).replace(/^=/, "");
  return net.isIP(target.split("/", 1)[0]!) !== 0;
}

function ruleSubnet(rule: string, loopbackAliases: boolean) {
  const [address = "", length] = rule.replace(/^=/, "").split("/", 2);
  const version = net.isIP(address);
  if (!version || address.includes("%")) return undefined;
  const plainAddress = rule === address;
  if (loopbackAliases && plainAddress && isLoopbackScopeTarget(address)) return undefined;
  const family = version === 4 ? "ipv4" : "ipv6";
  const width = version === 4 ? 32 : 128;
  const prefix = Number(length ?? width);
  return { address, family, prefix, key: `${family}/${prefix}` } as const;
}

export function assertDistinctScopeRules(authorized: readonly string[], excluded: readonly string[] = []): void {
  if (!authorized.length || !excluded.length) return;
  const included = new Set(authorized);
  const subnets = new Map<string, net.BlockList>();
  for (const rule of included) {
    const subnet = ruleSubnet(rule, true);
    if (!subnet) continue;
    const block = subnets.get(subnet.key) ?? new net.BlockList();
    block.addSubnet(subnet.address, subnet.prefix, subnet.family);
    subnets.set(subnet.key, block);
  }
  for (const rule of excluded) {
    const subnet = ruleSubnet(rule, false);
    if (included.has(rule) || (subnet && subnets.get(subnet.key)?.check(subnet.address, subnet.family))) {
      throw new Error(`Rule is both In scope and Excluded: ${JSON.stringify(rule)}`);
    }
  }
}

function ipInCidr(ip: string, entry: string): boolean {
  const [base, prefix] = entry.split("/");
  if (!base || prefix === undefined) return false;
  const version = net.isIP(ip);
  if (!version || net.isIP(base) !== version) return false;
  const family = version === 4 ? "ipv4" : "ipv6";
  const block = new net.BlockList();
  block.addSubnet(base, Number(prefix), family);
  return block.check(ip, family);
}

function matchEntry(target: string, entry: string, loopbackAliases: boolean): boolean {
  if (!entry) return false;
  if (entry.startsWith("=")) return target === entry.slice(1);
  if (target === entry) return true;
  if (entry.includes("/")) return ipInCidr(target, entry);
  if (loopbackAliases && isLoopbackScopeTarget(target) && isLoopbackScopeTarget(entry)) return true;
  const suffix = entry.startsWith("*.") ? entry.slice(2) : entry;
  return !net.isIP(target) && !net.isIP(suffix) && target.endsWith(`.${suffix}`);
}

export function targetMatchesScopeRules(target: string, rules: readonly string[], loopbackAliases = false): boolean {
  const normalized = normalizeScopeTarget(target);
  return normalized !== "" && rules.some((rule) => matchEntry(normalized, normalizeScopeRule(rule), loopbackAliases));
}
