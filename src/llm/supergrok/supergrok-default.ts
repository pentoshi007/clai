const SEED_MODEL = "grok-4.6";

let liveDefaultModel: string | undefined;

export function supergrokDefaultModel(): string {
  return liveDefaultModel ?? SEED_MODEL;
}

export function rememberSupergrokDefaultModel(models: readonly string[]): void {
  if (!models.includes(supergrokDefaultModel())) liveDefaultModel = models[0];
}
