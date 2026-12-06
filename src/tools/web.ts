import type {
  WebFetchRequest,
  WebFetchResponse,
  WebSearchRequest,
  WebSearchResponse,
  WebSearchResultItem,
} from "../deepseek/types.ts";
import {
  optionalPositiveInteger,
  parseObject,
  rejectUnknownProperties,
  requiredString,
} from "./args.ts";
import { truncateOutput } from "./run.ts";
import type { FunctionToolDefinition, ToolCall } from "./types.ts";

export const WEB_SEARCH_TOOL_NAME = "web_search";
export const WEB_FETCH_TOOL_NAME = "web_fetch";

const MAX_QUERIES = 5;
const MAX_QUERY_CHARS = 128;
const DEFAULT_SEARCH_COUNT = 10;
const MAX_SEARCH_COUNT = 20;
const MAX_SUMMARY_CHARS = 800;
const MAX_FETCH_BYTES = 32 * 1024;

export interface WebToolContext {
  searchWeb: (params: WebSearchRequest, signal?: AbortSignal) => Promise<WebSearchResponse>;
  fetchWeb: (params: WebFetchRequest, signal?: AbortSignal) => Promise<WebFetchResponse>;
  originalQuestion?: string;
}

export const webSearchToolDefinition: FunctionToolDefinition = {
  type: "function",
  name: WEB_SEARCH_TOOL_NAME,
  description:
    "Search the live web using DeepSeek Search. Accepts 1 to 5 queries (each up to 128 characters; supports site:, -site:, and quoted phrases) and returns ranked markdown links with summaries and dates. Use `web_fetch` afterward when you need the full text of a specific page.",
  parameters: {
    type: "object",
    properties: {
      queries: {
        type: "array",
        items: { type: "string" },
        minItems: 1,
        maxItems: MAX_QUERIES,
        description: "1 to 5 non-empty search queries to run in parallel.",
      },
      count: {
        type: "integer",
        minimum: 1,
        maximum: MAX_SEARCH_COUNT,
        description: `Maximum number of merged results to return (1-${MAX_SEARCH_COUNT}, default ${DEFAULT_SEARCH_COUNT}).`,
      },
    },
    required: ["queries"],
    additionalProperties: false,
  },
};

export const webFetchToolDefinition: FunctionToolDefinition = {
  type: "function",
  name: WEB_FETCH_TOOL_NAME,
  description:
    "Fetch a public http/https web page via DeepSeek Fetch and return its main content as Markdown. Cannot reach localhost or private intranet addresses.",
  parameters: {
    type: "object",
    properties: {
      url: {
        type: "string",
        description: "The public http:// or https:// URL to fetch.",
      },
    },
    required: ["url"],
    additionalProperties: false,
  },
};

function normalizeQuestion(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const collapsed = text.replace(/\s+/gu, " ").trim();
  if (!collapsed) return undefined;
  const chars = [...collapsed];
  return chars.length <= MAX_QUERY_CHARS ? collapsed : chars.slice(0, MAX_QUERY_CHARS).join("");
}

function formatExcerpt(text: string): string {
  const collapsed = text.replace(/\s+/gu, " ").trim();
  const chars = [...collapsed];
  if (chars.length <= MAX_SUMMARY_CHARS) return collapsed;
  return `${chars.slice(0, MAX_SUMMARY_CHARS - 1).join("")}…`;
}

function sourceLabel(item: WebSearchResultItem): string {
  const title = item.title?.trim();
  if (title) return title;
  try {
    return new URL(item.url).hostname;
  } catch {
    return item.url;
  }
}

function mergeRoundRobin(
  lists: readonly (readonly WebSearchResultItem[])[],
  limit: number,
): { items: WebSearchResultItem[]; truncated: boolean } {
  const seen = new Set<string>();
  const items: WebSearchResultItem[] = [];
  let truncated = false;
  const maxLen = lists.reduce((max, list) => Math.max(max, list.length), 0);

  for (let i = 0; i < maxLen; i += 1) {
    for (const list of lists) {
      const entry = list[i];
      if (!entry || !entry.url || seen.has(entry.url)) continue;
      seen.add(entry.url);
      if (items.length < limit) {
        items.push(entry);
      } else {
        truncated = true;
      }
    }
  }

  return { items, truncated };
}

function parseQueries(obj: Record<string, unknown>): string[] {
  const raw = obj.queries;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(`${WEB_SEARCH_TOOL_NAME} requires a non-empty string array 'queries'`);
  }
  if (raw.length > MAX_QUERIES) {
    throw new Error(`${WEB_SEARCH_TOOL_NAME} accepts at most ${MAX_QUERIES} queries per call`);
  }

  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== "string") {
      throw new Error(`${WEB_SEARCH_TOOL_NAME} field 'queries' must contain only strings`);
    }
    const trimmed = entry.trim();
    if (!trimmed) {
      throw new Error(`${WEB_SEARCH_TOOL_NAME} queries must not be empty`);
    }
    if ([...trimmed].length > MAX_QUERY_CHARS) {
      throw new Error(
        `${WEB_SEARCH_TOOL_NAME} query exceeds ${MAX_QUERY_CHARS} characters: "${trimmed.slice(0, 40)}..."`,
      );
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      deduped.push(trimmed);
    }
  }
  return deduped;
}

export async function executeWebSearchTool(
  call: ToolCall,
  context?: WebToolContext,
  signal?: AbortSignal,
): Promise<string> {
  if (!context) {
    throw new Error("web_search is not available in this context");
  }

  const args = parseObject(call.arguments, WEB_SEARCH_TOOL_NAME);
  rejectUnknownProperties(args, WEB_SEARCH_TOOL_NAME, ["queries", "count"]);

  const queries = parseQueries(args);
  const count = optionalPositiveInteger(
    args,
    WEB_SEARCH_TOOL_NAME,
    "count",
    DEFAULT_SEARCH_COUNT,
    MAX_SEARCH_COUNT,
  );
  const oriQuestion = normalizeQuestion(context.originalQuestion);

  const responses = await Promise.all(
    queries.map((query) =>
      context.searchWeb(
        {
          query,
          count,
          need_content: false,
          ...(oriQuestion !== undefined ? { ori_question: oriQuestion } : {}),
        },
        signal,
      ),
    ),
  );

  const { items, truncated } = mergeRoundRobin(
    responses.map((r) => r.results),
    count,
  );

  if (items.length === 0) {
    return "No results found.";
  }

  const lines = items.map((item) => {
    const label = sourceLabel(item);
    const rawExcerpt = item.summary?.trim() || item.snippet?.trim() || "";
    const meta: string[] = [];
    if (rawExcerpt) meta.push(formatExcerpt(rawExcerpt));
    if (item.date?.trim()) meta.push(`(${item.date.trim()})`);
    const suffix = meta.length > 0 ? ` — ${meta.join(" ")}` : "";
    return `- [${label}](${item.url})${suffix}`;
  });

  const parts = [`Sources:\n${lines.join("\n")}`];
  if (truncated) {
    parts.push(`(Showing the first ${items.length} sources. Refine the query for more.)`);
  }
  return parts.join("\n\n");
}

export async function executeWebFetchTool(
  call: ToolCall,
  context?: WebToolContext,
  signal?: AbortSignal,
): Promise<string> {
  if (!context) {
    throw new Error("web_fetch is not available in this context");
  }

  const args = parseObject(call.arguments, WEB_FETCH_TOOL_NAME);
  rejectUnknownProperties(args, WEB_FETCH_TOOL_NAME, ["url"]);

  const rawUrl = requiredString(args, WEB_FETCH_TOOL_NAME, "url").trim();
  if (!rawUrl) {
    throw new Error(`${WEB_FETCH_TOOL_NAME} requires a non-empty 'url'`);
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new Error(`${WEB_FETCH_TOOL_NAME} received an invalid URL: ${rawUrl}`);
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error(`${WEB_FETCH_TOOL_NAME} only supports http:// and https:// URLs`);
  }

  const result = await context.fetchWeb({ url: parsedUrl.toString() }, signal);
  const content = result.content.trim();
  if (!content) {
    return `URL: ${parsedUrl.toString()}\n\n(No readable content extracted.)`;
  }

  const title = result.title?.trim();
  const header = title ? `# ${title}\nURL: ${parsedUrl.toString()}` : `URL: ${parsedUrl.toString()}`;
  return truncateOutput(`${header}\n\n${content}`, MAX_FETCH_BYTES);
}
