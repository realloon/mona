import type { WebFetchRequest, WebFetchResponse, WebSearchRequest, WebSearchResponse, WebSearchResultItem } from "../deepseek/client.ts";
import { optionalPositiveInteger, parseObject, requiredString, type ToolCall, type ToolDefinition } from "./args.ts";
import { truncateOutput } from "./run.ts";

export const WEB_SEARCH_TOOL_NAME = "web_search";
export const WEB_FETCH_TOOL_NAME = "web_fetch";

const MAX_QUERIES = 5;
const MAX_QUERY_CHARS = 128;
const MAX_SUMMARY_CHARS = 800;

export interface WebToolContext {
  searchWeb: (params: WebSearchRequest, signal?: AbortSignal) => Promise<WebSearchResponse>;
  fetchWeb: (params: WebFetchRequest, signal?: AbortSignal) => Promise<WebFetchResponse>;
  originalQuestion?: string;
}

export const webSearchToolDefinition: ToolDefinition = {
  name: WEB_SEARCH_TOOL_NAME,
  description: "Search the live web using DeepSeek Search. Accepts 1 to 5 queries (each up to 128 characters; supports site:, -site:, and quoted phrases) and returns ranked markdown links with summaries and dates. Use `web_fetch` afterward when you need the full text of a specific page.",
  parameters: {
    type: "object",
    properties: {
      queries: { type: "array", items: { type: "string" }, minItems: 1, maxItems: MAX_QUERIES, description: "1 to 5 non-empty search queries to run in parallel." },
      count: { type: "integer", minimum: 1, maximum: 20, description: "Maximum number of merged results to return (1-20, default 10)." },
    },
    required: ["queries"],
    additionalProperties: false,
  },
};

export const webFetchToolDefinition: ToolDefinition = {
  name: WEB_FETCH_TOOL_NAME,
  description: "Fetch a public http/https web page via DeepSeek Fetch and return its main content as Markdown. Cannot reach localhost or private intranet addresses.",
  parameters: {
    type: "object",
    properties: { url: { type: "string", description: "The public http:// or https:// URL to fetch." } },
    required: ["url"],
    additionalProperties: false,
  },
};

const clipChars = (text: string, max: number, ellipsis = false) => {
  const collapsed = text.replace(/\s+/gu, " ").trim();
  const chars = [...collapsed];
  if (chars.length <= max) return collapsed;
  return ellipsis ? `${chars.slice(0, max - 1).join("")}…` : chars.slice(0, max).join("");
};

export async function executeWebSearchTool(call: ToolCall, context?: WebToolContext, signal?: AbortSignal): Promise<string> {
  if (!context) throw new Error("web_search is not available in this context");
  const args = parseObject(call.arguments, WEB_SEARCH_TOOL_NAME, ["queries", "count"]);
  const rawQueries = args.queries;
  if (!Array.isArray(rawQueries) || rawQueries.length === 0) throw new Error("web_search requires a non-empty string array 'queries'");
  if (rawQueries.length > MAX_QUERIES) throw new Error(`web_search accepts at most ${MAX_QUERIES} queries per call`);

  const queries: string[] = [];
  for (const entry of rawQueries) {
    if (typeof entry !== "string") throw new Error("web_search field 'queries' must contain only strings");
    const q = entry.trim();
    if (!q) throw new Error("web_search queries must not be empty");
    if ([...q].length > MAX_QUERY_CHARS) throw new Error(`web_search query exceeds ${MAX_QUERY_CHARS} characters: "${q.slice(0, 40)}..."`);
    if (!queries.includes(q)) queries.push(q);
  }

  const count = optionalPositiveInteger(args, WEB_SEARCH_TOOL_NAME, "count", 10, 20);
  const oriQuestion = context.originalQuestion ? clipChars(context.originalQuestion, MAX_QUERY_CHARS) : undefined;
  const responses = await Promise.all(
    queries.map((query) => context.searchWeb({ query, count, need_content: false, ...(oriQuestion ? { ori_question: oriQuestion } : {}) }, signal)),
  );

  const lists = responses.map((r) => r.results);
  const seen = new Set<string>();
  const items: WebSearchResultItem[] = [];
  let truncated = false;
  const maxLen = Math.max(0, ...lists.map((l) => l.length));
  for (let i = 0; i < maxLen; i++) {
    for (const list of lists) {
      const entry = list[i];
      if (!entry?.url || seen.has(entry.url)) continue;
      seen.add(entry.url);
      if (items.length < count) items.push(entry);
      else truncated = true;
    }
  }
  if (items.length === 0) return "No results found.";

  const lines = items.map((item) => {
    let label = item.title?.trim();
    if (!label) { try { label = new URL(item.url).hostname; } catch { label = item.url; } }
    const excerpt = item.summary?.trim() || item.snippet?.trim();
    const meta = [excerpt ? clipChars(excerpt, MAX_SUMMARY_CHARS, true) : "", item.date?.trim() ? `(${item.date.trim()})` : ""].filter(Boolean);
    return `- [${label}](${item.url})${meta.length ? ` — ${meta.join(" ")}` : ""}`;
  });

  return truncated
    ? `Sources:\n${lines.join("\n")}\n\n(Showing the first ${items.length} sources. Refine the query for more.)`
    : `Sources:\n${lines.join("\n")}`;
}

export async function executeWebFetchTool(call: ToolCall, context?: WebToolContext, signal?: AbortSignal): Promise<string> {
  if (!context) throw new Error("web_fetch is not available in this context");
  const args = parseObject(call.arguments, WEB_FETCH_TOOL_NAME, ["url"]);
  const rawUrl = requiredString(args, WEB_FETCH_TOOL_NAME, "url").trim();
  if (!rawUrl) throw new Error("web_fetch requires a non-empty 'url'");

  let parsedUrl: URL;
  try { parsedUrl = new URL(rawUrl); } catch { throw new Error(`web_fetch received an invalid URL: ${rawUrl}`); }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error("web_fetch only supports http:// and https:// URLs");
  }

  const result = await context.fetchWeb({ url: parsedUrl.toString() }, signal);
  const content = result.content.trim();
  if (!content) return `URL: ${parsedUrl.toString()}\n\n(No readable content extracted.)`;
  const title = result.title?.trim();
  const header = title ? `# ${title}\nURL: ${parsedUrl.toString()}` : `URL: ${parsedUrl.toString()}`;
  return truncateOutput(`${header}\n\n${content}`, 32 * 1024);
}
