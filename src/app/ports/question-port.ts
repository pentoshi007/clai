import type { PromptOrigin } from "./prompt-origin.js";
export interface QuestionOption {
  readonly label: string;
  readonly description?: string | undefined;
  readonly requiresInput?: boolean | "secret";
}

export interface UserQuestion {
  readonly question: string;
  readonly header?: string | undefined;
  readonly options: readonly QuestionOption[];
  readonly multiSelect: boolean;
  readonly choicesOnly?: boolean | undefined;
}

export interface QuestionAnswer {
  readonly selected: readonly string[];
  readonly inputs?: readonly { readonly label: string; readonly value: string }[];
  readonly custom?: string | undefined;
}

export interface QuestionRequest extends PromptOrigin {
  readonly questions: readonly UserQuestion[];
}

export interface QuestionPort {
  ask(request: QuestionRequest): Promise<readonly QuestionAnswer[] | undefined>;
}
