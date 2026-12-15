import { Parser } from "htmlparser2";
import type { CookieInfo, CookieSameSite } from "./types.js";

const HIDDEN = new Set(["script", "style", "noscript", "template", "svg", "canvas", "nav"]);
const BLOCKS = new Set([
  "address", "article", "aside", "blockquote", "body", "br", "caption", "dd", "details", "div", "dl", "dt",
  "fieldset", "figcaption", "figure", "footer", "form", "header", "hr", "li", "main", "ol", "p", "section",
  "summary", "table", "title", "tr", "ul", "h1", "h2", "h3", "h4", "h5", "h6",
]);

type Attributes = Record<string, string>;

function hidden(tag: string, attrs: Attributes): boolean {
  return HIDDEN.has(tag) || attrs.role === "navigation" || Object.hasOwn(attrs, "hidden") ||
    attrs["aria-hidden"] === "true" || /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i.test(attrs.style ?? "");
}

function resolveLink(raw: string | undefined, base: string | undefined): string | undefined {
  const href = raw?.trim();
  if (!href || href.startsWith("#")) return undefined;
  try {
    const url = new URL(href, base);
    if (url.protocol === "https:" || url.protocol === "http:") return url.href;
  } catch {
    if (!base && !/^[a-z][\w+.-]*:/i.test(href)) return href;
  }
  return undefined;
}

class LinkIndex {
  private entries = new Map<string, string>();
  private size = 0;
  private href: string | undefined;
  private label = "";

  open(href: string | undefined): void {
    this.href = href;
    this.label = "";
  }

  text(value: string): void {
    if (this.href && this.label.length < 512) this.label += value.slice(0, 512 - this.label.length);
  }

  close(): string {
    const href = this.href;
    this.href = undefined;
    if (!href || this.entries.has(href)) return "";
    const label = this.label.replace(/\s+/g, " ").trim();
    this.size += href.length + label.length;
    this.entries.set(href, label);
    return this.size >= 32_768 ? this.flush() : "";
  }

  flush(): string {
    if (!this.entries.size) return "";
    const lines = ["## Links"];
    for (const [href, label] of this.entries) {
      lines.push(label && label !== href ? `- [${label}](${href})` : `- ${href}`);
    }
    this.entries.clear();
    this.size = 0;
    return lines.join("\n");
  }
}

export class ReadablePage {
  private readonly parser = new Parser({
    onopentag: (tag, attrs) => this.open(tag, attrs),
    onclosetag: (tag) => this.close(tag),
    ontext: (text) => this.text(text),
  });
  private readonly links = new LinkIndex();
  private readonly lists: (number | null)[] = [];
  private readonly tables: { first: boolean; cells: number }[] = [];
  private pending = "";
  private separator = "";
  private started = false;
  private pre = false;
  private depth = 0;
  private skipped = 0;
  private scripted = false;
  private inTitle = false;
  private hasBodyText = false;
  private base: string | undefined;
  private consumed = 0;

  constructor(private readonly url?: string) {}

  write(chunk: string): string {
    this.parser.write(chunk);
    this.consumed += chunk.length;
    if (this.consumed - this.parser.startIndex > 4 * 1024 * 1024) throw new Error("HTML token exceeds the parser safety limit");
    return this.drain();
  }

  end(): string {
    this.parser.end();
    this.linkBlock(this.links.flush());
    if (!this.hasBodyText && this.scripted) {
      this.separator = "\n";
      this.emit("[No readable body in the server HTML. This page may require JavaScript.]");
    }
    return this.drain();
  }

  private drain(): string {
    const output = this.pending;
    this.pending = "";
    return output;
  }

  private emit(value: string): void {
    if (!value) return;
    if (this.started) this.pending += this.separator;
    this.pending += value;
    this.separator = "";
    this.started = true;
  }

  private text(value: string): void {
    if (this.skipped) return;
    this.links.text(value);
    if (!this.inTitle && value.trim()) this.hasBodyText = true;
    if (this.pre) return this.emit(value);
    if (/^\s/.test(value) && !this.separator) this.separator = " ";
    this.emit(value.trim().replace(/\s+/g, " "));
    if (/\s$/.test(value) && !this.separator) this.separator = " ";
  }

  private linkBlock(block: string): void {
    if (!block) return;
    this.separator = "\n\n";
    this.emit(block);
    this.separator = "\n";
  }

  private open(tag: string, attrs: Attributes): void {
    if (++this.depth > 4096) throw new Error("HTML nesting exceeds the parser safety limit");
    if (tag === "script") this.scripted = true;
    if (this.skipped || hidden(tag, attrs)) {
      this.skipped++;
      return;
    }
    if (this.pre) {
      if (tag === "br") this.emit("\n");
      return;
    }
    if (BLOCKS.has(tag)) this.separator = "\n";
    if (/^h[1-6]$/.test(tag)) return this.emit(`${"#".repeat(Number(tag[1]))} `);
    this.openElement(tag, attrs);
  }

  private openElement(tag: string, attrs: Attributes): void {
    switch (tag) {
      case "base": this.base ??= resolveLink(attrs.href, this.url); break;
      case "a": this.links.open(resolveLink(attrs.href, this.base ?? this.url)); break;
      case "title":
        this.inTitle = true;
        this.emit("# ");
        break;
      case "meta": this.metadata(attrs); break;
      case "img": this.image(attrs); break;
      case "input": this.field(attrs); break;
      case "blockquote": this.emit("> "); break;
      default: this.openStructure(tag, attrs);
    }
  }

  private metadata(attrs: Attributes): void {
    if (attrs.name?.toLowerCase() !== "description" || !attrs.content?.trim()) return;
    this.separator = "\n";
    this.emit(`Summary: ${attrs.content.trim().replace(/\s+/g, " ")}`);
    this.separator = "\n";
  }

  private image(attrs: Attributes): void {
    const description = attrs.alt?.trim() || resolveLink(attrs.src, this.base ?? this.url);
    if (description) this.text(` Image: ${description} `);
  }

  private field(attrs: Attributes): void {
    if (attrs.type === "hidden") return;
    const name = attrs["aria-label"] || attrs.placeholder || attrs.name;
    if (name) this.text(` input: ${name} `);
  }

  private openStructure(tag: string, { start = "1" }: Attributes): void {
    switch (tag) {
      case "pre":
        this.separator = "\n";
        this.emit("```\n");
        this.pre = true;
        break;
      case "ol": {
        const first = Number.parseInt(start, 10);
        this.lists.push(Number.isFinite(first) ? first : 1);
        break;
      }
      case "ul": this.lists.push(null); break;
      case "li": this.listItem(); break;
      case "table": this.tables.push({ first: true, cells: 0 }); break;
      case "tr": this.emit("|"); break;
      case "td":
      case "th": this.separator = " "; break;
    }
  }

  private listItem(): void {
    const number = this.lists.at(-1);
    const indent = "  ".repeat(Math.max(0, this.lists.length - 1));
    this.emit(indent + (number == null ? "- " : `${number}. `));
    if (number != null) this.lists[this.lists.length - 1] = number + 1;
  }

  private close(tag: string): void {
    this.depth--;
    if (this.skipped) {
      this.skipped--;
      return;
    }
    if (this.pre) {
      if (tag !== "pre") return;
      this.emit("\n```");
      this.pre = false;
      this.separator = "\n";
      return;
    }
    if (tag === "title") this.inTitle = false;
    if (tag === "a") this.linkBlock(this.links.close());
    if (tag === "ol" || tag === "ul") this.lists.pop();
    if (this.tables.length) this.closeTableElement(tag);
    if (BLOCKS.has(tag)) this.separator = "\n";
  }

  private closeTableElement(tag: string): void {
    const table = this.tables.at(-1)!;
    if (tag === "table") this.tables.pop();
    if (tag === "th" || tag === "td") {
      this.separator = " ";
      this.emit("|");
      table.cells++;
    }
    if (tag !== "tr") return;
    if (table.first && table.cells) this.emit(`\n|${" --- |".repeat(table.cells)}`);
    table.first = false;
    table.cells = 0;
  }
}

export function toReadableText(html: string, baseUrl?: string): string {
  const page = new ReadablePage(baseUrl);
  return page.write(html) + page.end();
}
const SAME_SITE_VALUES: ReadonlyMap<string, CookieSameSite> = new Map([
  ["strict", "Strict"],
  ["lax", "Lax"],
  ["none", "None"],
]);

export function parseSetCookie(value: string): CookieInfo {
  if (typeof value !== "string") {
    return { name: "", value: "" };
  }

  const parts = value.split(";");
  const head = (parts[0] ?? "").trim();

  const eqIdx = head.indexOf("=");
  let name: string;
  let cookieValue: string;
  if (eqIdx === -1) {
    name = head;
    cookieValue = "";
  } else {
    name = head.slice(0, eqIdx).trim();
    cookieValue = head.slice(eqIdx + 1).trim();
  }

  const result: CookieInfo = { name, value: cookieValue };

  for (let i = 1; i < parts.length; i++) {
    const attr = parts[i];
    if (typeof attr !== "string") continue;
    const trimmed = attr.trim();
    if (trimmed.length === 0) continue;

    const attrEq = trimmed.indexOf("=");
    const attrName =
      attrEq === -1 ? trimmed : trimmed.slice(0, attrEq).trim();
    const attrValue = attrEq === -1 ? "" : trimmed.slice(attrEq + 1).trim();
    const lowerName = attrName.toLowerCase();

    switch (lowerName) {
      case "domain": {
        if (attrValue.length > 0) result.domain = attrValue;
        break;
      }
      case "path": {
        if (attrValue.length > 0) result.path = attrValue;
        break;
      }
      case "expires": {
        const iso = parseHttpDate(attrValue);
        if (iso !== undefined) result.expires = iso;
        break;
      }
      case "max-age": {
        const n = parseMaxAge(attrValue);
        if (n !== undefined) result.maxAge = n;
        break;
      }
      case "httponly": {
        result.httpOnly = true;
        break;
      }
      case "secure": {
        result.secure = true;
        break;
      }
      case "samesite": {
        const canonical = SAME_SITE_VALUES.get(attrValue.toLowerCase());
        if (canonical !== undefined) result.sameSite = canonical;
        break;
      }
      default:
        break;
    }
  }

  return result;
}

function parseHttpDate(value: string): string | undefined {
  if (value.length === 0) return undefined;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return undefined;
  return new Date(ms).toISOString();
}

function parseMaxAge(value: string): number | undefined {
  if (value.length === 0) return undefined;
  if (!/^-?\d+$/.test(value)) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return undefined;
  if (!Number.isSafeInteger(n)) return undefined;
  return n;
}
