import type { McpServerSnippet } from "./config-file.js";

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const credentialName = /key|token|secret|pass(word)?|credential|cookie|authorization|connection[_-]?string|dsn/i;

function privateDefaults(inputs: unknown): Record<string, string> {
  const values: Record<string, string> = {};
  if (!Array.isArray(inputs)) return values;
  for (const input of inputs) {
    if (!record(input) || input.password !== true || typeof input.id !== "string") continue;
    if (typeof input.default !== "string" || input.default.includes("${")) continue;
    if (input.default) values[`input:${input.id}`] = input.default;
    delete input.default;
  }
  return values;
}

export function separateMcpInputs(snippet: McpServerSnippet) {
  const entry = structuredClone(snippet.entry);
  const values = privateDefaults(entry.inputs);
  const original = JSON.stringify(entry);

  function protect(map: Record<string, unknown>, key: string): void {
    const literal = map[key];
    if (typeof literal !== "string" || !literal || literal.includes("${")) return;
    let id = key;
    let suffix = 1;
    while (original.includes(`input:${id}`) || Object.hasOwn(values, `input:${id}`)) id = `${key}-${suffix++}`;
    const bearer = key.toLowerCase() === "authorization" && /^Bearer /i.test(literal);
    values[`input:${id}`] = bearer ? literal.slice(7) : literal;
    map[key] = `${bearer ? "Bearer " : ""}\${input:${id}}`;
  }

  for (const auth of [entry.auth, entry.oauth]) {
    if (!record(auth)) continue;
    protect(auth, "token");
    protect(auth, "clientSecret");
  }
  const authHeaders = record(entry.auth) ? entry.auth.headers : undefined;
  for (const headers of [entry.headers, authHeaders]) {
    if (!record(headers)) continue;
    for (const key of Object.keys(headers)) protect(headers, key);
  }
  for (const env of [entry.env, entry.environment]) {
    if (!record(env)) continue;
    for (const key of Object.keys(env).filter((name) => credentialName.test(name))) protect(env, key);
  }
  return { entry, values };
}
