import type { CompletionRequest } from "../../types.js";
import { ProviderError } from "../http.js";
import type { LlmProvider, ProviderAuth } from "../provider.js";
import { connectionFor, createGatewayCatalog } from "./catalog.js";
import { gatewayDefaultModel, gateways, type GatewayId } from "./registry.js";
import { gatewayRequest } from "./wire.js";

export function createGatewayProvider(id: GatewayId): LlmProvider {
  const { displayName, envVar } = gateways[id];
  const defaultModel = gatewayDefaultModel(id);
  const catalog = createGatewayCatalog(id);

  function send(request: CompletionRequest, auth: ProviderAuth, onToken?: (token: string) => void) {
    const model = request.model ?? defaultModel;
    return catalog.withModelMetadata(model, auth, request.signal, (resolved = model) =>
      gatewayRequest(id, connectionFor(id, auth), { ...request, provider: id, model: resolved }, onToken),
    );
  }

  return {
    id,
    displayName,
    envVar,
    defaultModel,
    reasoningStyle: "openai",
    validateKey: (key) => /^\S{8,}$/.test(key.trim()),
    async ping(auth) {
      connectionFor(id, auth);
      await catalog.listModels(auth);
    },
    ...catalog,
    isKeyScopedError: (error) => error instanceof ProviderError && error.status === 403,
    complete: (request, auth) => send(request, auth),
    stream: send,
  };
}
