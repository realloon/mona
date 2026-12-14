export type TtsVoiceId = "stella" | "tide";
export type TtsFormat = "wav" | "pcm";

export interface CreateTtsRequest {
  text: string;
  voice_id?: TtsVoiceId;
  format?: TtsFormat;
  filter_markdown?: boolean;
}

export interface WebSearchRequest {
  query: string;
  count?: number;
  ori_question?: string;
  need_content?: boolean;
}

export interface WebSearchResultItem {
  url: string;
  title?: string;
  snippet?: string;
  summary?: string;
  content?: string;
  date?: string | null;
  rerank_score?: number;
}

export interface WebSearchResponse {
  results: WebSearchResultItem[];
}

export interface WebFetchRequest {
  url: string;
}

export interface WebFetchResponse {
  content: string;
  title?: string;
}
