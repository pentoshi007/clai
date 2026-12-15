import type { ResponsePart } from "../output-selection.js";
import type { CapturedBody } from "../web/body-stream.js";
import type { HttpResponse, HttpTransportOptions } from "./request.js";

export interface RedirectHop {
  status: number;
  statusText: string;
  method: string;
  url: string;
  location: string;
  headers: Array<readonly [string, string]>;
}

function multiHeader(headers: Headers, name: string): string[] {
  const out: string[] = [];
  headers.forEach((value, key) => {
    if (key.toLowerCase() === name.toLowerCase()) out.push(value);
  });
  return out;
}

export function snapshotHeaders(headers: Headers): Array<readonly [string, string]> {
  const out: Array<readonly [string, string]> = [];
  headers.forEach((value, key) => {
    if (key.toLowerCase() !== "set-cookie") out.push([key, value]);
  });
  const setCookies =
    typeof headers.getSetCookie === "function"
      ? headers.getSetCookie()
      : multiHeader(headers, "set-cookie");
  for (const value of setCookies) out.push(["set-cookie", value]);
  return out;
}

const PRIORITY_HEADER_RE =
  /^(set-cookie|server|x-powered-by|x-aspnet|x-generator|x-frame-options|x-content-type-options|x-xss-protection|content-security-policy|content-type|location|www-authenticate|access-control-|strict-transport|referrer-policy|permissions-policy|cross-origin-|cache-control|via|cf-ray|x-request-id|x-amz-|x-served|link|allow|retry-after)$/i;

function redirectLines(input: HttpResponse, forwardSensitive: boolean): string[] {
  if (!input.redirectHops.length) return [];
  const { response, finalMethod, usedUrl, redirectHops } = input;
  const chain = redirectHops.map((hop) => `${hop.status} ${hop.method} ${hop.url} → ${hop.location}`);
  chain.push(`${response.status} ${finalMethod} ${response.url || usedUrl}`);
  const lines = [`redirects: ${chain.join(" → ")}`];
  const crossedOrigin = redirectHops.some((hop) => new URL(hop.url).origin !== new URL(hop.location, hop.url).origin);
  if (crossedOrigin) {
    lines.push(forwardSensitive
      ? "redirect credentials: explicitly forwarded across origin change"
      : "redirect credentials: Authorization, Proxy-Authorization, and Cookie stripped across origin change");
  }
  lines.push("", "Redirect responses (headers runtime-normalized):");
  for (const hop of redirectHops) {
    lines.push(`  ${hop.status} ${hop.statusText} ${hop.method} ${hop.url}`, `  location: ${hop.location}`);
    for (const [key, value] of hop.headers) lines.push(`  ${key}: ${value}`);
    lines.push("");
  }
  return lines;
}

function captureLine(body: CapturedBody, part: ResponsePart): string {
  if (part === "headers") return "bodyCapture=skipped(responsePart=headers)";
  const bits = [
    `bodyBytes=${body.bytesReceived}`,
    `bodySha256=${body.sha256}`,
    `charset=${body.charset}(${body.charsetSource})`,
  ];
  if (body.unsupportedCharset) bits.push(`unsupportedCharset=${body.unsupportedCharset}`);
  if (body.truncated) bits.push(`truncated@${body.bytesReceived}`);
  return bits.join(" ");
}

function headerLines(headers: Headers): string[] {
  const priority: string[] = [];
  const rest: string[] = [];
  for (const [key, value] of snapshotHeaders(headers)) {
    const lines = PRIORITY_HEADER_RE.test(key) ? priority : rest;
    lines.push(`${key}: ${value}`);
  }
  return ["", "Final response headers (runtime-normalized; Set-Cookie preserved separately):", ...priority, ...rest];
}

function requestLine(exchange: HttpResponse, requestedUrl: string, method: string, captured: string): string {
  const { response, finalMethod, usedUrl, attempts } = exchange;
  const meta = [`attempts=${attempts}`, captured];
  if (usedUrl !== requestedUrl) meta.push(`via=${usedUrl}`);
  const changedUrl = requestedUrl !== (response.url || usedUrl) && !exchange.redirectHops.length;
  if (method !== finalMethod || changedUrl) meta.push(`requested=${method} ${requestedUrl}`);
  return meta.join(" ");
}

function finalHeaders(headers: Headers, sample: string, previousError: unknown): string[] {
  const lines = headerLines(headers);
  const tech = deriveTechHints(headers, sample, headers.get("content-type") ?? "");
  if (tech) lines.push("", `Tech hints: ${tech}`);
  if (previousError) {
    const err = previousError instanceof Error ? previousError.message : String(previousError);
    lines.push("", `note: earlier network error during retries: ${err}`);
  }
  return lines;
}

export function formatHttpEvidence(
  requestedUrl: string, method: string, exchange: HttpResponse, body: CapturedBody,
  options: HttpTransportOptions, part: ResponsePart,
): string {
  if (part === "body") return "";
  const { response, finalMethod, usedUrl, lastNetworkError } = exchange;
  const url = response.url || usedUrl;
  const lines = [`${response.status} ${response.statusText} ${finalMethod} ${url}`];
  if (options.insecureTls) {
    lines.push("TLS: verification DISABLED (insecureTls=true) — hostname/cert not validated; authorized-test only.");
  }
  lines.push(...redirectLines(exchange, options.forwardSensitiveHeaders === true));
  lines.push(requestLine(exchange, requestedUrl, method, captureLine(body, part)));
  if (part !== "headers") {
    lines.push("capture: response-body bytes after Fetch transfer/content decoding; SHA-256 covers exactly the captured bytes");
  }
  if (url.startsWith("https:") && !options.insecureTls) {
    lines.push("TLS: leaf cert not captured by http.fetch — use web.fetch with includeTls=true for fingerprint/SAN.");
  }
  lines.push(...finalHeaders(response.headers, body.sample, lastNetworkError));
  if (part !== "headers" && finalMethod !== "HEAD") lines.push("", "Body:", "");
  return lines.join("\n");
}

function deriveTechHints(
  headers: Headers,
  body: string,
  contentType: string,
): string {
  const bits: string[] = [];
  const server = headers.get("server");
  if (server) bits.push(`server=${server}`);
  const powered = headers.get("x-powered-by");
  if (powered) bits.push(`x-powered-by=${powered}`);
  const gen = headers.get("x-generator");
  if (gen) bits.push(`x-generator=${gen}`);
  const cookies =
    typeof headers.getSetCookie === "function"
      ? headers.getSetCookie()
      : multiHeader(headers, "set-cookie");
  if (cookies.length) {
    const names = cookies
      .map((c) => c.split("=")[0]?.trim())
      .filter(Boolean)
      .slice(0, 8);
    if (names.length) bits.push(`cookies=${names.join(",")}`);
  }
  if (contentType) bits.push(`content-type=${contentType.split(";")[0]?.trim()}`);
  const sample = body.slice(0, 8_000);
  if (/\/_next\//i.test(sample) || /__NEXT_DATA__/i.test(sample)) {
    bits.push("marker=next.js");
  } else if (/wp-content|wordpress/i.test(sample)) {
    bits.push("marker=wordpress");
  } else if (/csrfmiddlewaretoken|django/i.test(sample)) {
    bits.push("marker=django");
  } else if (/react/i.test(sample) && /data-reactroot|__REACT/i.test(sample)) {
    bits.push("marker=react");
  }
  return bits.join("; ");
}
