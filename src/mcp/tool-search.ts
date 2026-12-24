import type { McpToolMetadata } from "./types.js";

function words(text: string): string[] {
  return text.replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

export function capabilityKeywords(tools: readonly McpToolMetadata[], budget: number): string {
  const counts = new Map<string, number>();
  for (const tool of tools) {
    for (const term of new Set(words(tool.toolName))) {
      if (term.length > 2 && /\p{L}/u.test(term)) counts.set(term, (counts.get(term) ?? 0) + 1);
    }
  }
  const terms: string[] = [];
  for (const [term] of [...counts].sort((a, b) => b[1] - a[1])) {
    if (term.length + 1 > budget) continue;
    terms.push(term);
    budget -= term.length + 1;
  }
  return terms.join(" ");
}

function aliases(tool: McpToolMetadata): string[] {
  return [tool.canonicalName, tool.toolName, tool.wireName, tool.title ?? ""].map(name => name.toLowerCase());
}

export function selectToolNames(tools: readonly McpToolMetadata[], names: readonly string[]) {
  const requested = new Set(names.map(name => name.trim().toLowerCase()).filter(Boolean));
  const missing = new Set(requested);
  const matches = tools.filter(tool => {
    const found = aliases(tool).filter(name => requested.has(name));
    for (const name of found) missing.delete(name);
    return found.length > 0;
  });
  return { matches, missing: [...missing] };
}

interface Posting {
  readonly index: number;
  frequency: number;
  named: boolean;
}

interface Match {
  readonly tool: McpToolMetadata;
  readonly index: number;
  hits: number;
  score: number;
  strong: boolean;
}

const K1 = 1.2;
const indexes = new WeakMap<McpToolMetadata, ToolIndex>();

class ToolIndex {
  private readonly postings = new Map<string, Map<number, Posting>>();
  private readonly documents: readonly McpToolMetadata[];

  constructor(tools: readonly McpToolMetadata[]) {
    this.documents = tools.slice();
    this.addField(tool => tool.toolName, 6, 0.25, true);
    this.addField(tool => tool.title ?? "", 4, 0.4, true);
    this.addField(tool => tool.serverName, 3, 0);
    this.addField(tool => Object.keys(tool.inputSchema.properties).join(" "), 2, 0.5);
    this.addField(tool => tool.description, 1, 0.75);
  }

  matches(tools: readonly McpToolMetadata[]): boolean {
    return tools.length === this.documents.length && tools.every((tool, i) => tool === this.documents[i]);
  }

  private addField(text: (tool: McpToolMetadata) => string, boost: number, b: number, named = false): void {
    const fields = this.documents.map(tool => words(text(tool)));
    const mean = fields.reduce((sum, field) => sum + field.length, 0) / fields.length;
    if (!mean) return;
    fields.forEach((terms, index) => {
      const increment = boost / (1 - b + b * terms.length / mean);
      for (const term of terms) {
        let list = this.postings.get(term);
        if (!list) this.postings.set(term, list = new Map());
        const entry = list.get(index);
        if (entry) entry.frequency += increment;
        else list.set(index, { index, frequency: increment, named });
      }
    });
  }

  search(terms: readonly string[]): Match[] {
    const matches = new Map<number, Match>();
    for (const term of terms) {
      const postings = this.postings.get(term);
      if (!postings) continue;
      const idf = Math.log1p((this.documents.length - postings.size + 0.5) / (postings.size + 0.5));
      for (const { index, frequency, named } of postings.values()) {
        const match = matches.get(index) ?? { index, tool: this.documents[index]!, score: 0, hits: 0, strong: false };
        match.hits++;
        const saturation = frequency * (K1 + 1) / (frequency + K1);
        match.score += idf * saturation * (named ? 1.4 : 1);
        if ((named && idf >= 0.5) || (term.length >= 4 && idf >= 2.5)) match.strong = true;
        matches.set(index, match);
      }
    }
    return [...matches.values()];
  }
}

function rankedMatches(tools: readonly McpToolMetadata[], terms: readonly string[]): Match[] {
  const key = tools[0];
  if (!key || !terms.length) return [];
  let index = indexes.get(key);
  if (!index?.matches(tools)) {
    index = new ToolIndex(tools);
    indexes.set(key, index);
  }
  return index.search(terms);
}

export function searchTools(tools: readonly McpToolMetadata[], query: string) {
  const exact = selectToolNames(tools, [query]);
  if (exact.matches.length) return exact;
  const terms = [...new Set(words(query))].slice(0, 32);
  const ranked = rankedMatches(tools, terms);
  const full = ranked.filter(entry => entry.hits === terms.length);
  if (full.length) return { matches: byRelevance(full), missing: [] };
  const parts = query.toLowerCase().split(/\s+/);
  const partial = tools.filter(tool => {
    const text = `${tool.canonicalName} ${tool.wireName} ${tool.title ?? ""} ${tool.description}`.toLowerCase();
    return parts.every(part => text.includes(part));
  });
  if (partial.length) return { matches: partial, missing: [] };
  return { matches: byRelevance(ranked), missing: [], related: ranked.length > 0 };
}

function byRelevance(entries: Match[]): McpToolMetadata[] {
  return entries.sort((a, b) => b.score - a.score || b.hits - a.hits || a.index - b.index).map(entry => entry.tool);
}

export function suggestedTools(tools: readonly McpToolMetadata[], prompt: string): McpToolMetadata[] {
  const text = prompt.slice(-8_000);
  const tokens = text.toLowerCase().match(/[\p{L}\p{N}_.\/-]+/gu) ?? [];
  const names = new Set(tokens.filter(token => token.length > 2).map(token => token.replace(/\.+$/, "")));
  const qualified = tools.filter(tool => names.has(tool.canonicalName.toLowerCase()) || names.has(tool.wireName.toLowerCase()));
  const terms = [...new Set(words(text).filter(word => word.length > 2))].slice(-40);
  const ranked = rankedMatches(tools, terms).filter(entry =>
    entry.strong || names.has(entry.tool.toolName.toLowerCase()) || (entry.hits >= 2 && entry.score >= 3));
  return [...new Set([...qualified, ...byRelevance(ranked)])];
}
