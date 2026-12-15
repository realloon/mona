import type { LanguageModel, LanguageModelCallOptions, LanguageModelGenerateResult, ModelMessage } from "./types.ts";

export interface GenerateTextOptions extends Omit<LanguageModelCallOptions, "messages"> {
  model: LanguageModel;
  prompt?: string;
  messages?: readonly ModelMessage[];
}

export type GenerateTextResult = LanguageModelGenerateResult;

export async function generateText(options: GenerateTextOptions): Promise<GenerateTextResult> {
  const { model, prompt, messages, ...rest } = options;
  if (prompt !== undefined && messages !== undefined) {
    throw new Error("generateText accepts either `prompt` or `messages`, not both");
  }
  const resolved: readonly ModelMessage[] = messages ?? (prompt !== undefined ? [{ role: "user", content: prompt }] : []);
  if (resolved.length === 0) {
    throw new Error("generateText requires a non-empty `prompt` or `messages`");
  }
  return model.doGenerate({ ...rest, messages: resolved });
}
