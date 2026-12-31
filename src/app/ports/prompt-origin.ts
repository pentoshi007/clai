export interface PromptOrigin {
  readonly requester?: "main" | { readonly number: number; readonly title: string } | undefined;
  readonly signal?: AbortSignal | undefined;
}
