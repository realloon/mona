import { describe, expect, test } from "bun:test";
import { DeepSeekApiError, DeepSeekClient, extractOutputText } from "../src/deepseek/client.ts";

describe("DeepSeekClient", () => {
  test("sends POST /responses with bearer auth, default model, and instructions", async () => {
    let capturedUrl = "";
    let capturedAuth = "";
    let capturedBody: Record<string, unknown> | undefined;

    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl = typeof input === "string" ? input : input.toString();
      capturedAuth = (init?.headers as Record<string, string>)?.Authorization ?? "";
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;

      return new Response(
        JSON.stringify({
          id: "resp_123",
          status: "completed",
          model: "deepseek-flash",
          output: [
            {
              type: "reasoning",
              content: [{ type: "reasoning_text", text: "thinking..." }],
            },
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "你好，我是 Mona！" }],
            },
          ],
          usage: { input_tokens: 12, output_tokens: 8, total_tokens: 20 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const client = new DeepSeekClient({
      apiKey: "sk-test",
      defaultModel: "deepseek-flash",
      defaultInstructions: "你是 Mona",
      fetchFn,
    });

    const { text, response } = await client.replyText("你好");

    expect(capturedUrl).toBe("https://api.deepseek.com/responses");
    expect(capturedAuth).toBe("Bearer sk-test");
    expect(capturedBody).toEqual({
      model: "deepseek-flash",
      instructions: "你是 Mona",
      input: "你好",
    });
    expect(text).toBe("你好，我是 Mona！");
    expect(response.id).toBe("resp_123");
  });

  test("extractOutputText joins multiple output_text segments and handles refusals", () => {
    const joined = extractOutputText({
      id: "resp_1",
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          content: [
            { type: "output_text", text: "第一段，" },
            { type: "output_text", text: "第二段。" },
          ],
        },
      ],
    });
    expect(joined).toBe("第一段，第二段。");

    const refused = extractOutputText({
      id: "resp_2",
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "refusal", refusal: "无法回答该请求" }],
        },
      ],
    });
    expect(refused).toBe("无法回答该请求");
  });

  test("throws DeepSeekApiError on HTTP error with request id", async () => {
    const fetchFn = (async () =>
      new Response(
        JSON.stringify({
          error: { message: "Invalid API key", type: "authentication_error", code: "invalid_api_key" },
        }),
        {
          status: 401,
          headers: {
            "Content-Type": "application/json",
            "x-request-id": "req-abc",
          },
        },
      )) as unknown as typeof fetch;

    const client = new DeepSeekClient({
      apiKey: "sk-bad",
      fetchFn,
    });

    try {
      await client.replyText("hi");
      throw new Error("expected error");
    } catch (err) {
      expect(err).toBeInstanceOf(DeepSeekApiError);
      const apiErr = err as DeepSeekApiError;
      expect(apiErr.status).toBe(401);
      expect(apiErr.code).toBe("invalid_api_key");
      expect(apiErr.requestId).toBe("req-abc");
    }
  });

  test("synthesizeSpeech sends POST /v1/tools/tts with pcm format and returns audio bytes", async () => {
    let capturedUrl = "";
    let capturedBody: Record<string, unknown> | undefined;

    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl = typeof input === "string" ? input : input.toString();
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 200,
        headers: { "Content-Type": "application/octet-stream" },
      });
    }) as unknown as typeof fetch;

    const client = new DeepSeekClient({ apiKey: "sk-tts", fetchFn });
    const bytes = await client.synthesizeSpeech({ text: "你好" });

    expect(capturedUrl).toBe("https://api.deepseek.com/v1/tools/tts");
    expect(capturedBody).toEqual({
      text: "你好",
      voice_id: "stella",
      format: "pcm",
      filter_markdown: true,
    });
    expect(Array.from(bytes)).toEqual([1, 2, 3, 4]);
  });

  test("uploadFile sends multipart POST /files with purpose before file", async () => {
    let capturedUrl = "";
    let capturedAuth = "";
    let fieldOrder: string[] = [];
    let uploadedFilename = "";
    let uploadedPurpose = "";

    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl = typeof input === "string" ? input : input.toString();
      capturedAuth = (init?.headers as Record<string, string>)?.Authorization ?? "";
      const form = init?.body as FormData;
      fieldOrder = Array.from(form.keys());
      uploadedPurpose = String(form.get("purpose"));
      const file = form.get("file") as File;
      uploadedFilename = file.name;

      return new Response(
        JSON.stringify({
          id: "file-api-img-1",
          object: "file",
          bytes: 4,
          filename: file.name,
          purpose: uploadedPurpose,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const client = new DeepSeekClient({ apiKey: "sk-files", fetchFn });
    const uploaded = await client.uploadFile({
      data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      filename: "shot.png",
      contentType: "image/png",
      purpose: "user_data",
    });

    expect(capturedUrl).toBe("https://api.deepseek.com/files");
    expect(capturedAuth).toBe("Bearer sk-files");
    expect(fieldOrder).toEqual(["purpose", "file"]);
    expect(uploadedPurpose).toBe("user_data");
    expect(uploadedFilename).toBe("shot.png");
    expect(uploaded.id).toBe("file-api-img-1");
  });

  test("searchWeb and fetchWeb send POST /v1/tools/search and /v1/tools/fetch", async () => {
    const calls: Array<{ url: string; auth: string; body: Record<string, unknown> }> = [];
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const auth = (init?.headers as Record<string, string>)?.Authorization ?? "";
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push({ url, auth, body });

      if (url.endsWith("/v1/tools/search")) {
        return new Response(
          JSON.stringify({
            results: [
              {
                url: "https://example.com/a",
                title: "Example A",
                snippet: "Short snippet",
                summary: "Longer LLM summary",
                date: "2026-12-01",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response(
        JSON.stringify({
          title: "Example A",
          content: "# Heading\n\nBody text.",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const client = new DeepSeekClient({ apiKey: "sk-web", fetchFn });
    const searchRes = await client.searchWeb({
      query: "deepseek search api",
      count: 5,
      ori_question: "帮我查一下",
      need_content: false,
    });
    const fetchRes = await client.fetchWeb({ url: "https://example.com/a" });

    expect(calls[0]).toEqual({
      url: "https://api.deepseek.com/v1/tools/search",
      auth: "Bearer sk-web",
      body: {
        query: "deepseek search api",
        count: 5,
        ori_question: "帮我查一下",
        need_content: false,
      },
    });
    expect(searchRes.results[0]?.summary).toBe("Longer LLM summary");

    expect(calls[1]).toEqual({
      url: "https://api.deepseek.com/v1/tools/fetch",
      auth: "Bearer sk-web",
      body: { url: "https://example.com/a" },
    });
    expect(fetchRes.content).toBe("# Heading\n\nBody text.");
  });
});
