import type { CatalogFacts } from "../catalog-facts.js";
import { gatewayEnvPrefix, gateways, type GatewayId, type GatewayWire } from "./registry.js";

export function parseGatewayWire(raw: string): GatewayWire | undefined {
  switch (raw.trim().toLowerCase().replace(/^\/?(?:v1\/)?/, "")) {
    case "chat":
    case "chat/completions":
    case "chat-completions":
      return "chat-completions";
    case "responses":
      return "responses";
    case "messages":
    case "anthropic-messages":
      return "anthropic-messages";
    default:
      return undefined;
  }
}

function availableWires(provider: GatewayId, facts?: CatalogFacts): GatewayWire[] {
  const wires: GatewayWire[] = ["chat-completions", "responses"];
  if (provider !== "tarka") wires.push("anthropic-messages");
  const published = facts?.apis?.map(parseGatewayWire);
  return published ? wires.filter((wire) => published.includes(wire)) : wires;
}

function preferredWire(provider: GatewayId, model: string): GatewayWire {
  if (provider === "tarka") return "responses";
  if (/(?:^|\/|-)claude(?:-|$)/i.test(model)) return "anthropic-messages";
  if (/(?:^|\/)(?:gpt-|codex|o\d(?:-|$))/i.test(model)) return "responses";
  return "chat-completions";
}

export function gatewayWire(provider: GatewayId, model: string, facts?: CatalogFacts): GatewayWire {
  const wires = availableWires(provider, facts);
  const variable = `${gatewayEnvPrefix(provider)}_API`;
  const selected = process.env[variable]?.trim().toLowerCase();
  if (selected && selected !== "auto") {
    const wire = parseGatewayWire(selected);
    if (!wire || !wires.includes(wire)) {
      throw new Error(`${variable}=${selected} is unavailable for ${gateways[provider].displayName}/${model}. Use auto or ${wires.join(", ")}.`);
    }
    return wire;
  }
  const recommended = facts?.wireApi && parseGatewayWire(facts.wireApi);
  if (recommended && wires.includes(recommended)) return recommended;
  const preferred = preferredWire(provider, model);
  if (wires.includes(preferred)) return preferred;
  if (wires[0]) return wires[0];
  throw new Error(`No compatible text API for ${gateways[provider].displayName}/${model}.`);
}
