import { describe, expect, test } from "bun:test";
import {
  AiApiError,
  createOpenAIResponses,
  generateText,
  type ModelMessage,
} from "../src/ai/index.ts";

describe("createOpenAIResponses", () => {
  test("sends POST /responses with bearer auth, instructions, tools, and reasoning effort", async () => {
    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> | undefined;

    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl = typeof input === "string" ? input : input.toString();
      capturedHeaders = (init?.headers as Record<string, string>) ?? {};
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;

      return new Response(
        JSON.stringify({
          id: "resp_123",
          status: "completed",
          model: "deepseek-flash",
          output: [
            {
              id: "rs_1",
              type: "reasoning",
              content: [{ type: "reasoning_text", text: "thinking..." }],
              encrypted_content: "enc-xyz",
            },
            {
              id: "msg_1",
              type: "message",
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text: "你好，我是 Mona！" }],
            },
          ],
          usage: {
            input_tokens: 12,
            output_tokens: 8,
            total_tokens: 20,
            input_tokens_details: { cached_tokens: 6 },
            output_tokens_details: { reasoning_tokens: 3 },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const deepseek = createOpenAIResponses({
      name: "deepseek",
      baseURL: "https://api.deepseek.com/",
      apiKey: "sk-test",
      headers: { "X-Custom": "yes" },
      fetchFn,
    });

    const result = await generateText({
      model: deepseek("deepseek-flash", { reasoningEffort: "medium" }),
      system: "你是 Mona",
      prompt: "你好",
      tools: [
        {
          name: "ping",
          description: "Ping tool",
          parameters: { type: "object", properties: {} },
        },
      ],
    });

    expect(capturedUrl).toBe("https://api.deepseek.com/responses");
    expect(capturedHeaders.Authorization).toBe("Bearer sk-test");
    expect(capturedHeaders["X-Custom"]).toBe("yes");
    expect(capturedBody).toEqual({
      model: "deepseek-flash",
      instructions: "你是 Mona",
      reasoning: { effort: "medium" },
      tools: [
        {
          type: "function",
          name: "ping",
          description: "Ping tool",
          parameters: { type: "object", properties: {} },
        },
      ],
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "你好" }] }],
    });
    expect(result.text).toBe("你好，我是 Mona！");
    expect(result.finishReason).toBe("stop");
    expect(result.usage).toEqual({
      inputTokens: 12,
      cachedInputTokens: 6,
      outputTokens: 8,
      reasoningTokens: 3,
      totalTokens: 20,
    });
    expect(result.response.id).toBe("resp_123");
    expect(result.content[0]?.type).toBe("reasoning");
  });

  test("preserves raw reasoning and message items for same provider, and strips foreign metadata across providers", async () => {
    const capturedInputs: unknown[][] = [];
    const fetchFn = (async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { input: unknown[] };
      capturedInputs.push(body.input);

      if (capturedInputs.length === 1) {
        return new Response(
          JSON.stringify({
            id: "resp_1",
            status: "completed",
            output: [
              {
                id: "rs_ds_1",
                type: "reasoning",
                content: [{ type: "reasoning_text", text: "ds thought" }],
                encrypted_content: "ds-enc",
              },
              {
                id: "fc_ds_1",
                type: "function_call",
                call_id: "call_1",
                name: "read",
                arguments: '{"path":"a.png"}',
              },
            ],
          }),
        );
      }

      return new Response(
        JSON.stringify({
          id: `resp_${capturedInputs.length}`,
          status: "completed",
          output: [
            {
              id: `msg_${capturedInputs.length}`,
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "ok" }],
            },
          ],
        }),
      );
    }) as unknown as typeof fetch;

    const deepseek = createOpenAIResponses({
      name: "deepseek",
      baseURL: "https://api.deepseek.com",
      apiKey: "sk-ds",
      fetchFn,
    });
    const openai = createOpenAIResponses({
      name: "openai",
      baseURL: "https://api.openai.com/v1",
      apiKey: "sk-oa",
      fetchFn,
    });

    const first = await generateText({
      model: deepseek("deepseek-flash"),
      prompt: "read a.png",
    });

    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const history: ModelMessage[] = [
      { role: "user", content: "read a.png" },
      { role: "assistant", content: first.content },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call_1",
            toolName: "read",
            output: [
              { type: "text", text: "Image file: a.png" },
              { type: "image", image: pngBytes, mediaType: "image/png" },
            ],
          },
        ],
      },
    ];

    // Same provider replays exact reasoning item and function_call item, plus data URL image in tool output
    await generateText({ model: deepseek("deepseek-flash"), messages: history });
    expect(capturedInputs[1]).toEqual([
      { type: "message", role: "user", content: [{ type: "input_text", text: "read a.png" }] },
      {
        id: "rs_ds_1",
        type: "reasoning",
        content: [{ type: "reasoning_text", text: "ds thought" }],
        encrypted_content: "ds-enc",
      },
      {
        id: "fc_ds_1",
        type: "function_call",
        call_id: "call_1",
        name: "read",
        arguments: '{"path":"a.png"}',
      },
      {
        type: "function_call_output",
        call_id: "call_1",
        output: [
          { type: "input_text", text: "Image file: a.png" },
          {
            type: "input_image",
            image_url: `data:image/png;base64,${Buffer.from(pngBytes).toString("base64")}`,
          },
        ],
      },
    ]);

    // Switching to another Responses provider omits foreign DeepSeek reasoning & raw IDs
    await generateText({ model: openai("gpt-5.4"), messages: history });
    expect(capturedInputs[2]).toEqual([
      { type: "message", role: "user", content: [{ type: "input_text", text: "read a.png" }] },
      {
        type: "function_call",
        call_id: "call_1",
        name: "read",
        arguments: '{"path":"a.png"}',
      },
      {
        type: "function_call_output",
        call_id: "call_1",
        output: [
          { type: "input_text", text: "Image file: a.png" },
          {
            type: "input_image",
            image_url: `data:image/png;base64,${Buffer.from(pngBytes).toString("base64")}`,
          },
        ],
      },
    ]);
  });

  test("throws AiApiError with status, code, provider, and requestId on HTTP failure", async () => {
    const fetchFn = (async () =>
      new Response(
        JSON.stringify({
          error: {
            message: "Invalid API key",
            type: "authentication_error",
            code: "invalid_api_key",
          },
        }),
        {
          status: 401,
          headers: {
            "Content-Type": "application/json",
            "x-request-id": "req-abc",
          },
        },
      )) as unknown as typeof fetch;

    const provider = createOpenAIResponses({
      name: "openai",
      apiKey: "sk-bad",
      fetchFn,
    });

    try {
      await generateText({ model: provider("gpt-5.4"), prompt: "hi" });
      throw new Error("expected error");
    } catch (err) {
      expect(err).toBeInstanceOf(AiApiError);
      const apiErr = err as AiApiError;
      expect(apiErr.provider).toBe("openai");
      expect(apiErr.status).toBe(401);
      expect(apiErr.code).toBe("invalid_api_key");
      expect(apiErr.requestId).toBe("req-abc");
    }
  });
});
