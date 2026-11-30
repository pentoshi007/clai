import { modelCatalogFacts } from "../../llm/capabilities.js";
import type { ProviderId } from "../../types.js";

export interface ModelIdentity {
  readonly names: readonly string[];
  readonly numbers: readonly string[];
}

const VENDOR_PREFIX = /^(?:(?:us|eu|apac|ap|ca|jp|au|global)\.)?(?:anthropic|meta|amazon|mistral|cohere|ai21|deepseek|qwen|openai|google|moonshot(?:ai)?|zai|xai|minimax|nvidia|writer)\./;
const VARIANT_SUFFIX = /:(?:free|beta|latest|online|nitro|floor|extended|exacto|thinking)$/;
const SNAPSHOT_SUFFIX = /(?:-v\d+:\d+|[-_@](?:20\d{2}[-_]?\d{2}[-_]?\d{2}|\d{4}|0\d{2})|[-_]latest)$/;
const NOISE = new Set(["latest", "instruct", "chat", "it", "hf", "fp8", "fp16", "bf16", "int4", "int8", "awq", "gptq", "gguf", "maas", "meta"]);

function aliasOf(provider: ProviderId | string, model: string): string {
  try {
    return modelCatalogFacts(provider, model)?.canonicalModel?.trim() || model;
  } catch {
    return model;
  }
}

export function modelIdentity(provider: ProviderId | string, model: string): ModelIdentity {
  let id = aliasOf(provider, model).toLowerCase().trim().replace(/\[[^\]]*\]/g, "");
  id = id.slice(id.lastIndexOf("/") + 1).replace(VENDOR_PREFIX, "");
  for (let previous = ""; previous !== id;) {
    previous = id;
    id = id.replace(VARIANT_SUFFIX, "").replace(SNAPSHOT_SUFFIX, "");
  }
  const tokens = id
    .replace(/:/g, "-")
    .replace(/([a-z])(\d)/g, "$1-$2")
    .split(/[-_.\s]+/)
    .filter((token) => token && !NOISE.has(token));
  const numbers = tokens.filter((token) => /^\d+$/.test(token)).map((token) => String(Number(token)));
  const names = tokens.filter((token) => !/^\d+$/.test(token)).sort();
  return Object.freeze({ names: Object.freeze(names), numbers: Object.freeze(numbers) });
}

export function modelIdentityKey(provider: ProviderId | string, model: string): string {
  const identity = modelIdentity(provider, model);
  return `${identity.names.join("+")}#${identity.numbers.join(".")}`;
}

export function sameModel(
  left: { readonly provider: ProviderId | string; readonly model: string },
  right: { readonly provider: ProviderId | string; readonly model: string },
): boolean {
  if (left.provider === right.provider && left.model === right.model) return true;
  if (left.model.trim().toLowerCase() === right.model.trim().toLowerCase()) return true;
  const a = modelIdentity(left.provider, left.model);
  const b = modelIdentity(right.provider, right.model);
  return a.names.length > 0 && a.names.join("+") === b.names.join("+") && a.numbers.join(".") === b.numbers.join(".");
}
