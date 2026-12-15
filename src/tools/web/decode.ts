import { Buffer } from "node:buffer";

export interface BodyDecoder {
  decoder: TextDecoder;
  charsetSource: "bom" | "content-type" | "html-meta" | "default" | "fallback";
  unsupportedCharset?: string;
}

const HTML_CONTENT_TYPE_RE = /^(?:text\/html|application\/xhtml\+xml)\b/i;
const CONTENT_TYPE_CHARSET_RE = /(?:^|;)\s*charset\s*=\s*["']?([^;\s"']+)/i;
const META_CHARSET_RE = /<meta\b[^>]*\bcharset\s*=\s*["']?([^\s"'/>;]+)/i;
const META_HTTP_EQUIV_RE = /<meta\b[^>]*\bcontent\s*=\s*["'][^"']*charset\s*=\s*([^\s;"']+)/i;

function byteOrderMark(sample: Buffer): string | undefined {
  if (sample[0] === 0xff && sample[1] === 0xfe) return "utf-16le";
  if (sample[0] === 0xfe && sample[1] === 0xff) return "utf-16be";
  if (sample[0] === 0xef && sample[1] === 0xbb && sample[2] === 0xbf) return "utf-8";
  return undefined;
}

export function createBodyDecoder(sample: Buffer, contentType?: string): BodyDecoder {
  const bom = byteOrderMark(sample);
  if (bom) return { decoder: new TextDecoder(bom), charsetSource: "bom" };
  const declared = charsetFromContentType(contentType);
  const meta = !declared && looksLikeHtml(sample, contentType) ? charsetFromHtmlMeta(sample) : undefined;
  const requested = declared ?? meta;
  if (!requested) return { decoder: new TextDecoder(), charsetSource: "default" };
  try {
    return { decoder: new TextDecoder(requested), charsetSource: declared ? "content-type" : "html-meta" };
  } catch {
    return { decoder: new TextDecoder(), charsetSource: "fallback", unsupportedCharset: requested };
  }
}

function charsetFromContentType(contentType: string | undefined): string | undefined {
  if (!contentType) return undefined;
  const match = contentType.match(CONTENT_TYPE_CHARSET_RE);
  return match?.[1]?.trim();
}

export function looksLikeHtml(body: Buffer, contentType: string | undefined): boolean {
  if (contentType && HTML_CONTENT_TYPE_RE.test(contentType)) return true;
  if (contentType && !/^(?:text\/plain|application\/octet-stream)\b/i.test(contentType)) {
    return false;
  }
  const probe = body.subarray(0, 512).toString("latin1");
  return /<!doctype\s+html|<html\b|<head\b|<meta\b/i.test(probe);
}

function charsetFromHtmlMeta(body: Buffer): string | undefined {
  const probe = body.subarray(0, 8_192).toString("latin1");
  return probe.match(META_CHARSET_RE)?.[1]?.trim()
    ?? probe.match(META_HTTP_EQUIV_RE)?.[1]?.trim();
}
