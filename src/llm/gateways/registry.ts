export const gatewayIds = [
  "routerplus",
  "fireworks-nexus",
  "tarka",
  "openkodo",
  "opendesign",
  "commandcode",
] as const;

export type GatewayId = (typeof gatewayIds)[number];
export type GatewayWire = "chat-completions" | "responses" | "anthropic-messages";

interface Gateway {
  readonly displayName: string;
  readonly baseUrl: string;
  readonly envVar: string;
  readonly alternateEnv?: string;
  readonly docs: string;
  readonly publicModels?: boolean;
}

export const gateways: Readonly<Record<GatewayId, Gateway>> = {
  routerplus: {
    displayName: "RouterPlus",
    baseUrl: "https://api.routerplus.com/v1",
    envVar: "ROUTERPLUS_API_KEY",
    alternateEnv: "TM_API_KEY",
    docs: "https://app.routerplus.com/docs/api-responses",
  },
  "fireworks-nexus": {
    displayName: "Fireworks/Nexus",
    baseUrl: "https://api.fireworks.ai/inference/v1",
    envVar: "FIREWORKS_NEXUS_API_KEY",
    alternateEnv: "FIREWORKS_API_KEY",
    docs: "https://docs.fireworks.ai/nexus/apis-and-sdks",
  },
  tarka: {
    displayName: "Tarka",
    baseUrl: "https://tarka.rest/v1",
    envVar: "TARKA_API_KEY",
    docs: "https://tarkahq.com/docs/api/inference/",
  },
  openkodo: {
    displayName: "OpenKodo",
    baseUrl: "https://api.openkodo.ai/v1",
    envVar: "OPENKODO_API_KEY",
    alternateEnv: "OPENKODO_KEY",
    docs: "https://openkodo.ai/docs/api",
    publicModels: true,
  },
  opendesign: {
    displayName: "OpenDesign Router",
    baseUrl: "https://amr-link.open-design.ai/v1",
    envVar: "OPENDESIGN_API_KEY",
    docs: "https://router.open-design.ai/docs/",
  },
  commandcode: {
    displayName: "Command Code",
    baseUrl: "https://api.commandcode.ai/provider/v1",
    envVar: "COMMANDCODE_API_KEY",
    alternateEnv: "CMD_API_KEY",
    docs: "https://commandcode.ai/docs/provider",
    publicModels: true,
  },
};

export function isGateway(provider: string): provider is GatewayId {
  return Object.hasOwn(gateways, provider);
}

export function mapGateways<T>(build: (id: GatewayId) => T): Record<GatewayId, T> {
  return {
    routerplus: build("routerplus"),
    "fireworks-nexus": build("fireworks-nexus"),
    tarka: build("tarka"),
    openkodo: build("openkodo"),
    opendesign: build("opendesign"),
    commandcode: build("commandcode"),
  };
}

export function gatewayEnvPrefix(provider: GatewayId): string {
  return provider.toUpperCase().replaceAll("-", "_");
}

export const CATALOG_DEFAULT = "catalog-default";

export function gatewayDefaultModel(provider: GatewayId): string {
  return provider === "fireworks-nexus" ? "auto" : CATALOG_DEFAULT;
}

export function gatewayInfo(id: GatewayId): string {
  const { displayName, envVar, alternateEnv, baseUrl, docs, publicModels } = gateways[id];
  const prefix = gatewayEnvPrefix(id);
  const formats = id === "tarka" ? "chat, responses" : "chat, responses, messages";
  return `${displayName} — live model catalog

  Base URL    ${baseUrl}
  Credential  ${envVar}${alternateEnv ? ` or ${alternateEnv}` : ""}
  Setup       clai set ${id} <key> · clai use ${id}
  Endpoint    ${prefix}_BASE_URL or clai set ${id} --url <url>
  Protocol    ${prefix}_API (auto, ${formats})

/model refresh reloads models, limits and capabilities. /effort only lists levels
published by the selected model. Use /model <id> to pin a model.
${id === "fireworks-nexus" ? "Use /model to select a coding model, a router alias, or Nexus Auto." : "The default uses the first eligible chat model from the server."}
${publicModels ? "The public model list does not validate your key or plan.\n" : ""}
Docs: ${docs}`;
}
