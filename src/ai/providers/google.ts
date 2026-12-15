import { postJson } from "../http.ts";
import { resolveImagePart } from "../media.ts";
import type {
  AssistantContentPart, BaseModelSettings, BaseProviderOptions, FinishReason, ImagePart,
  LanguageModel, LanguageModelCallOptions, LanguageModelGenerateResult,
  ModelMessage, ProviderMetadata, ReasoningEffort, ToolCallPart, UserContentPart,
} from "../types.ts";

export type GoogleThinkingLevel = "minimal" | "low" | "medium" | "high" | "xhigh";
export type GoogleProviderOptions = BaseProviderOptions;
export interface GoogleModelSettings extends BaseModelSettings {
  thinkingLevel?: GoogleThinkingLevel;
  thinkingBudget?: number;
  includeThoughts?: boolean;
}
export type GoogleProvider = (modelId: string, settings?: GoogleModelSettings) => LanguageModel;

interface GeminiPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  inlineData?: { mimeType: string; data: string };
  fileData?: { mimeType?: string; fileUri: string };
  functionCall?: { id?: string; name: string; args?: Record<string, unknown> };
  functionResponse?: { id?: string; name: string; response: Record<string, unknown> };
}

interface GeminiResponse {
  responseId?: string;
  modelVersion?: string;
  candidates?: Array<{ content?: { parts?: GeminiPart[] }; finishReason?: string }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
    cachedContentTokenCount?: number;
    thoughtsTokenCount?: number;
  };
}

const EFFORT_TO_LEVEL: Record<ReasoningEffort, GoogleThinkingLevel> = {
  none: "minimal", low: "low", medium: "medium", high: "high", max: "xhigh",
};
const FILTER_REASONS = new Set(["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII"]);

const googleMeta = (meta: ProviderMetadata | undefined, provider: string) =>
  meta?.google?.provider === provider ? meta.google : undefined;

const imageToPart = (part: ImagePart): GeminiPart => {
  const r = resolveImagePart(part);
  return r.kind === "url" ? { fileData: { mimeType: r.mediaType, fileUri: r.url } } : { inlineData: { mimeType: r.mediaType, data: r.base64 } };
};

const userParts = (content: string | UserContentPart[]): GeminiPart[] =>
  typeof content === "string" ? [{ text: content }] : content.map((p) => (p.type === "text" ? { text: p.text } : imageToPart(p)));

function parseJsonObj(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  try {
    const p: unknown = JSON.parse(raw);
    return typeof p === "object" && p !== null && !Array.isArray(p) ? (p as Record<string, unknown>) : { value: p };
  } catch {
    return { raw };
  }
}

function toGeminiContents(messages: readonly ModelMessage[], provider: string) {
  const contents: Array<{ role: "user" | "model"; parts: GeminiPart[] }> = [];
  const nativeIds = new Set<string>();
  const push = (role: "user" | "model", parts: GeminiPart[]) => {
    if (!parts.length) return;
    const last = contents[contents.length - 1];
    if (last?.role === role) last.parts.push(...parts);
    else contents.push({ role, parts: [...parts] });
  };

  for (const msg of messages) {
    if (msg.role === "user") {
      push("user", userParts(msg.content));
    } else if (msg.role === "assistant") {
      const parts: GeminiPart[] = [];
      for (const p of msg.content) {
        const meta = googleMeta(p.providerMetadata, provider);
        const sig = typeof meta?.thoughtSignature === "string" ? { thoughtSignature: meta.thoughtSignature } : {};
        if (p.type === "reasoning") {
          if (meta) parts.push({ thought: true, ...(p.text !== undefined ? { text: p.text } : {}), ...sig });
        } else if (p.type === "text") {
          parts.push({ text: p.text, ...sig });
        } else {
          const hasId = meta?.hasId === true;
          if (hasId) nativeIds.add(p.toolCallId);
          parts.push({ functionCall: { ...(hasId ? { id: p.toolCallId } : {}), name: p.toolName, args: parseJsonObj(p.args) }, ...sig });
        }
      }
      push("model", parts);
    } else {
      const parts: GeminiPart[] = [];
      for (const r of msg.content) {
        const idField = nativeIds.has(r.toolCallId) ? { id: r.toolCallId } : {};
        if (typeof r.output === "string") {
          parts.push({ functionResponse: { ...idField, name: r.toolName, response: { output: r.output } } });
        } else {
          const texts = r.output.filter((p) => p.type === "text").map((p) => p.text);
          const imgs = r.output.filter((p) => p.type === "image").map(imageToPart);
          parts.push({ functionResponse: { ...idField, name: r.toolName, response: { output: texts.join("\n") } } }, ...imgs);
        }
      }
      push("user", parts);
    }
  }
  return contents;
}

function parseResponse(raw: GeminiResponse, provider: string) {
  const candidate = raw.candidates?.[0];
  const content: AssistantContentPart[] = [];
  const texts: string[] = [];
  const toolCalls: ToolCallPart[] = [];

  for (const p of candidate?.content?.parts ?? []) {
    const sig = typeof p.thoughtSignature === "string" ? { thoughtSignature: p.thoughtSignature } : {};
    if (p.thought === true) {
      content.push({ type: "reasoning", ...(typeof p.text === "string" ? { text: p.text } : {}), providerMetadata: { google: { provider, ...sig } } });
    } else if (p.functionCall) {
      const hasId = typeof p.functionCall.id === "string" && p.functionCall.id.length > 0;
      const tc: ToolCallPart = {
        type: "tool-call",
        toolCallId: hasId ? p.functionCall.id! : `call_${crypto.randomUUID()}`,
        toolName: p.functionCall.name,
        args: JSON.stringify(p.functionCall.args ?? {}),
        providerMetadata: { google: { provider, hasId, ...sig } },
      };
      content.push(tc);
      toolCalls.push(tc);
    } else if (typeof p.text === "string") {
      texts.push(p.text);
      content.push({ type: "text", text: p.text, ...(sig.thoughtSignature ? { providerMetadata: { google: { provider, ...sig } } } : {}) });
    }
  }

  const r = candidate?.finishReason;
  const finishReason: FinishReason = toolCalls.length
    ? "tool-calls"
    : r === "STOP" ? "stop" : r === "MAX_TOKENS" ? "length" : r && FILTER_REASONS.has(r) ? "content-filter" : "other";
  return { content, text: texts.join("").trim(), toolCalls, finishReason };
}

export function createGoogle(opts: GoogleProviderOptions): GoogleProvider {
  const provider = opts.name?.trim() || "google";
  const baseURL = (opts.baseURL ?? "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/, "");

  return (modelId, settings = {}): LanguageModel => {
    const normalizedModel = modelId.replace(/^models\//, "");
    return {
      specificationVersion: "v1",
      provider,
      modelId: normalizedModel,
      async doGenerate(call: LanguageModelCallOptions): Promise<LanguageModelGenerateResult> {
        const gOpts = call.providerOptions?.google;
        const thinkingBudget = (gOpts?.thinkingBudget as number | undefined) ?? settings.thinkingBudget;
        const effort = call.reasoningEffort ?? settings.reasoningEffort;
        const thinkingLevel =
          (gOpts?.thinkingLevel as GoogleThinkingLevel | undefined) ??
          settings.thinkingLevel ??
          (thinkingBudget === undefined && effort !== undefined ? EFFORT_TO_LEVEL[effort] : undefined);
        const includeThoughts = (gOpts?.includeThoughts as boolean | undefined) ?? settings.includeThoughts;

        const thinkingConfig = {
          ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
          ...(thinkingBudget !== undefined ? { thinkingBudget } : {}),
          ...(includeThoughts !== undefined ? { includeThoughts } : {}),
        };
        const temp = call.temperature ?? settings.temperature;
        const topP = call.topP ?? settings.topP;
        const maxOut = call.maxOutputTokens ?? settings.maxOutputTokens;
        const generationConfig = {
          ...(temp !== undefined ? { temperature: temp } : {}),
          ...(topP !== undefined ? { topP } : {}),
          ...(maxOut !== undefined ? { maxOutputTokens: maxOut } : {}),
          ...(Object.keys(thinkingConfig).length ? { thinkingConfig } : {}),
        };

        const { data: raw } = await postJson<GeminiResponse>({
          provider,
          label: "POST :generateContent",
          url: `${baseURL}/models/${encodeURIComponent(normalizedModel)}:generateContent`,
          headers: { ...opts.headers, "x-goog-api-key": opts.apiKey },
          body: {
            contents: toGeminiContents(call.messages, provider),
            ...(call.system ? { systemInstruction: { parts: [{ text: call.system }] } } : {}),
            ...(call.tools?.length
              ? { tools: [{ functionDeclarations: call.tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.parameters })) }] }
              : {}),
            ...(Object.keys(generationConfig).length ? { generationConfig } : {}),
          },
          timeoutMs: opts.timeoutMs ?? 60_000,
          signal: call.signal,
          fetchFn: opts.fetchFn ?? fetch,
          parseError: (p) => {
            const e = (p ?? {}) as { error?: { code?: number; status?: string; message?: string }; message?: string };
            return { code: e.error?.status ?? (e.error?.code ? String(e.error.code) : undefined), detail: e.error?.message ?? e.message };
          },
        });

        const u = raw.usageMetadata;
        return {
          ...parseResponse(raw, provider),
          usage: u && {
            inputTokens: u.promptTokenCount,
            cachedInputTokens: u.cachedContentTokenCount,
            outputTokens: u.candidatesTokenCount !== undefined || u.thoughtsTokenCount !== undefined ? (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0) : undefined,
            reasoningTokens: u.thoughtsTokenCount,
            totalTokens: u.totalTokenCount,
          },
          response: { id: raw.responseId ?? crypto.randomUUID(), modelId: raw.modelVersion ?? normalizedModel, raw },
        };
      },
    };
  };
}
