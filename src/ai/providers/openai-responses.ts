import { AiApiError } from "../errors.ts";
import { postJson } from "../http.ts";
import { imagePartToUrl } from "../media.ts";
import type {
  AssistantContentPart, BaseModelSettings, BaseProviderOptions, FinishReason,
  LanguageModel, LanguageModelCallOptions, LanguageModelGenerateResult,
  ModelMessage, ProviderMetadata, ToolCallPart, UserContentPart,
} from "../types.ts";

export type OpenAIResponsesProviderOptions = BaseProviderOptions;
export type OpenAIResponsesModelSettings = BaseModelSettings;
export type OpenAIResponsesProvider = (modelId: string, settings?: OpenAIResponsesModelSettings) => LanguageModel;

interface RawResponsesObject {
  id?: string;
  status?: string;
  model?: string;
  output?: Array<Record<string, unknown>>;
  output_text?: string;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
    input_tokens_details?: { cached_tokens?: number };
    output_tokens_details?: { reasoning_tokens?: number };
  };
  incomplete_details?: { reason?: string } | null;
  error?: { code?: string | null; message?: string } | null;
}

const rawItemOf = (meta: ProviderMetadata | undefined, provider: string) => {
  const e = meta?.openaiResponses;
  return e?.provider === provider && typeof e.rawItem === "object" && e.rawItem !== null
    ? (e.rawItem as Record<string, unknown>)
    : undefined;
};

const mapParts = (content: string | UserContentPart[]) =>
  typeof content === "string"
    ? [{ type: "input_text", text: content }]
    : content.map((p) => (p.type === "text" ? { type: "input_text", text: p.text } : { type: "input_image", image_url: imagePartToUrl(p) }));

function toInputItems(messages: readonly ModelMessage[], provider: string): Array<Record<string, unknown>> {
  const items: Array<Record<string, unknown>> = [];
  for (const msg of messages) {
    if (msg.role === "user") {
      items.push({ type: "message", role: "user", content: mapParts(msg.content) });
    } else if (msg.role === "assistant") {
      for (const p of msg.content) {
        const raw = rawItemOf(p.providerMetadata, provider);
        if (raw) items.push(raw);
        else if (p.type === "text") items.push({ type: "message", role: "assistant", content: [{ type: "output_text", text: p.text }] });
        else if (p.type === "tool-call") items.push({ type: "function_call", call_id: p.toolCallId, name: p.toolName, arguments: p.args });
      }
    } else {
      for (const r of msg.content) {
        items.push({ type: "function_call_output", call_id: r.toolCallId, output: typeof r.output === "string" ? r.output : mapParts(r.output) });
      }
    }
  }
  return items;
}

function parseOutput(raw: RawResponsesObject, provider: string) {
  const content: AssistantContentPart[] = [];
  const texts: string[] = [];
  const toolCalls: ToolCallPart[] = [];
  const metaOf = (rawItem: Record<string, unknown>): ProviderMetadata => ({ openaiResponses: { provider, rawItem } });

  for (const item of raw.output ?? []) {
    if (item.type === "reasoning") {
      const readTexts = (v: unknown) => (Array.isArray(v) ? v.map((p: { text?: unknown }) => (typeof p?.text === "string" ? p.text : "")).filter(Boolean) : []);
      const text = readTexts(item.content).join("\n");
      const summary = readTexts(item.summary);
      content.push({ type: "reasoning", ...(text ? { text } : {}), ...(summary.length ? { summary } : {}), providerMetadata: metaOf(item) });
    } else if (item.type === "message" && Array.isArray(item.content)) {
      const joined = item.content
        .map((p: { type?: string; text?: unknown; refusal?: unknown }) =>
          p.type === "output_text" && typeof p.text === "string" ? p.text : p.type === "refusal" && typeof p.refusal === "string" ? p.refusal : "",
        )
        .join("");
      if (joined) { texts.push(joined); content.push({ type: "text", text: joined, providerMetadata: metaOf(item) }); }
    } else if (item.type === "function_call") {
      const tc: ToolCallPart = {
        type: "tool-call",
        toolCallId: String(item.call_id ?? ""),
        toolName: String(item.name ?? ""),
        args: String(item.arguments ?? ""),
        providerMetadata: metaOf(item),
      };
      content.push(tc);
      toolCalls.push(tc);
    }
  }

  let text = texts.join("").trim();
  if (!text && typeof raw.output_text === "string") {
    text = raw.output_text.trim();
    if (text && !content.length) content.push({ type: "text", text });
  }
  const finishReason: FinishReason = toolCalls.length
    ? "tool-calls"
    : raw.status === "completed"
      ? "stop"
      : raw.status === "incomplete" && raw.incomplete_details?.reason === "max_output_tokens"
        ? "length"
        : raw.status === "incomplete" && raw.incomplete_details?.reason === "content_filter"
          ? "content-filter"
          : raw.status === "failed"
            ? "error"
            : "other";
  return { content, text, toolCalls, finishReason };
}

export function createOpenAIResponses(opts: OpenAIResponsesProviderOptions): OpenAIResponsesProvider {
  const provider = opts.name?.trim() || "openai-responses";
  const baseURL = (opts.baseURL ?? "https://api.openai.com/v1").replace(/\/+$/, "");

  return (modelId, settings = {}): LanguageModel => ({
    specificationVersion: "v1",
    provider,
    modelId,
    async doGenerate(call: LanguageModelCallOptions): Promise<LanguageModelGenerateResult> {
      const temperature = call.temperature ?? settings.temperature;
      const topP = call.topP ?? settings.topP;
      const maxOutputTokens = call.maxOutputTokens ?? settings.maxOutputTokens;
      const effort = call.reasoningEffort ?? settings.reasoningEffort;

      const { data: raw, text: body, status, requestId } = await postJson<RawResponsesObject>({
        provider,
        label: "POST /responses",
        url: `${baseURL}/responses`,
        headers: { ...opts.headers, Authorization: `Bearer ${opts.apiKey}` },
        body: {
          model: modelId,
          input: toInputItems(call.messages, provider),
          ...(call.system !== undefined ? { instructions: call.system } : {}),
          ...(call.tools !== undefined ? { tools: call.tools.map((t) => ({ type: "function", ...t })) } : {}),
          ...(temperature !== undefined ? { temperature } : {}),
          ...(topP !== undefined ? { top_p: topP } : {}),
          ...(maxOutputTokens !== undefined ? { max_output_tokens: maxOutputTokens } : {}),
          ...(effort !== undefined ? { reasoning: { effort } } : {}),
        },
        timeoutMs: opts.timeoutMs ?? 60_000,
        signal: call.signal,
        fetchFn: opts.fetchFn ?? fetch,
        parseError: (p) => {
          const e = (p ?? {}) as { error?: { code?: string | null; type?: string; message?: string }; message?: string };
          return { code: e.error?.code ?? undefined, type: e.error?.type, detail: e.error?.message ?? e.message };
        },
      });

      if (raw.status === "failed" && raw.error) {
        throw new AiApiError({
          provider,
          message: `${provider} response failed (code=${raw.error.code ?? "unknown"}): ${raw.error.message ?? "unknown error"}`,
          status,
          code: raw.error.code ?? undefined,
          requestId,
          body,
        });
      }

      const u = raw.usage;
      return {
        ...parseOutput(raw, provider),
        usage: u && {
          inputTokens: u.input_tokens,
          cachedInputTokens: u.input_tokens_details?.cached_tokens,
          outputTokens: u.output_tokens,
          reasoningTokens: u.output_tokens_details?.reasoning_tokens,
          totalTokens: u.total_tokens,
        },
        response: { id: raw.id ?? "", modelId: raw.model ?? modelId, raw },
      };
    },
  });
}
