import { describe, expect, test } from "bun:test";
import { AiApiError, createGoogle, generateText, type ModelMessage } from "../src/ai/index.ts";

describe("createGoogle", () => {
  test("sends generateContent with x-goog-api-key, merged consecutive user turns, parametersJsonSchema, and thinkingConfig", async () => {
    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> | undefined;

    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl = typeof input === "string" ? input : input.toString();
      capturedHeaders = (init?.headers as Record<string, string>) ?? {};
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;

      return new Response(
        JSON.stringify({
          responseId: "gem-resp-1",
          modelVersion: "gemini-2.5-flash-001",
          candidates: [
            {
              finishReason: "STOP",
              content: {
                role: "model",
                parts: [
                  { thought: true, text: "thinking step", thoughtSignature: "sig-thought-1" },
                  { text: "你好，我是 Gemini 驱动的 Mona！" },
                ],
              },
            },
          ],
          usageMetadata: {
            promptTokenCount: 40,
            cachedContentTokenCount: 20,
            candidatesTokenCount: 15,
            thoughtsTokenCount: 10,
            totalTokenCount: 65,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const google = createGoogle({
      apiKey: "goog-key-123",
      fetchFn,
    });

    const result = await generateText({
      model: google("gemini-2.5-flash", {
        thinkingLevel: "medium",
        includeThoughts: true,
        temperature: 0.7,
      }),
      system: "你是 Mona",
      messages: [
        { role: "user", content: "晚上好" },
        { role: "user", content: "Current time: 2026-12-14T20:00:00+08:00" },
      ],
      tools: [
        {
          name: "read",
          description: "Read a file",
          parameters: {
            type: "object",
            properties: { path: { type: "string" } },
            required: ["path"],
            additionalProperties: false,
          },
        },
      ],
    });

    expect(capturedUrl).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
    );
    expect(capturedHeaders["x-goog-api-key"]).toBe("goog-key-123");
    expect(capturedBody).toEqual({
      systemInstruction: { parts: [{ text: "你是 Mona" }] },
      contents: [
        {
          role: "user",
          parts: [
            { text: "晚上好" },
            { text: "Current time: 2026-12-14T20:00:00+08:00" },
          ],
        },
      ],
      tools: [
        {
          functionDeclarations: [
            {
              name: "read",
              description: "Read a file",
              parametersJsonSchema: {
                type: "object",
                properties: { path: { type: "string" } },
                required: ["path"],
                additionalProperties: false,
              },
            },
          ],
        },
      ],
      generationConfig: {
        temperature: 0.7,
        thinkingConfig: {
          thinkingLevel: "medium",
          includeThoughts: true,
        },
      },
    });

    expect(result.text).toBe("你好，我是 Gemini 驱动的 Mona！");
    expect(result.finishReason).toBe("stop");
    expect(result.response.id).toBe("gem-resp-1");
    expect(result.usage).toEqual({
      inputTokens: 40,
      cachedInputTokens: 20,
      outputTokens: 25,
      reasoningTokens: 10,
      totalTokens: 65,
    });
  });

  test("round-trips thoughtSignature, functionCall id, and multimodal tool outputs", async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    let round = 0;

    const fetchFn = (async (_input: string | URL | Request, init?: RequestInit) => {
      round += 1;
      capturedBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);

      if (round === 1) {
        return new Response(
          JSON.stringify({
            responseId: "gem-tc-1",
            candidates: [
              {
                finishReason: "STOP",
                content: {
                  role: "model",
                  parts: [
                    {
                      functionCall: { id: "gcall-1", name: "read", args: { path: "pic.png" } },
                      thoughtSignature: "sig-fc-abc",
                    },
                  ],
                },
              },
            ],
          }),
        );
      }

      return new Response(
        JSON.stringify({
          responseId: "gem-tc-2",
          candidates: [
            {
              finishReason: "STOP",
              content: {
                role: "model",
                parts: [{ text: "看到图片了。" }],
              },
            },
          ],
        }),
      );
    }) as unknown as typeof fetch;

    const google = createGoogle({ apiKey: "goog-key", fetchFn });
    const model = google("gemini-3-flash-preview");

    const first = await generateText({ model, prompt: "看下 pic.png" });
    expect(first.finishReason).toBe("tool-calls");
    expect(first.toolCalls).toHaveLength(1);
    expect(first.toolCalls[0]!.toolCallId).toBe("gcall-1");

    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const messages: ModelMessage[] = [
      { role: "user", content: "看下 pic.png" },
      { role: "assistant", content: first.content },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "gcall-1",
            toolName: "read",
            output: [
              { type: "text", text: "Image file: pic.png" },
              { type: "image", image: pngBytes, mediaType: "image/png" },
            ],
          },
        ],
      },
    ];

    const second = await generateText({ model, messages });
    expect(second.text).toBe("看到图片了。");
    expect(capturedBodies[1]!.contents).toEqual([
      { role: "user", parts: [{ text: "看下 pic.png" }] },
      {
        role: "model",
        parts: [
          {
            functionCall: { id: "gcall-1", name: "read", args: { path: "pic.png" } },
            thoughtSignature: "sig-fc-abc",
          },
        ],
      },
      {
        role: "user",
        parts: [
          {
            functionResponse: {
              id: "gcall-1",
              name: "read",
              response: { output: "Image file: pic.png" },
            },
          },
          {
            inlineData: {
              mimeType: "image/png",
              data: Buffer.from(pngBytes).toString("base64"),
            },
          },
        ],
      },
    ]);
  });

  test("throws AiApiError on Google API HTTP errors", async () => {
    const fetchFn = (async () =>
      new Response(
        JSON.stringify({
          error: {
            code: 403,
            message: "API key not valid",
            status: "PERMISSION_DENIED",
          },
        }),
        { status: 403, headers: { "Content-Type": "application/json" } },
      )) as unknown as typeof fetch;

    const google = createGoogle({ apiKey: "bad-key", fetchFn });

    try {
      await generateText({ model: google("gemini-2.5-flash"), prompt: "hi" });
      throw new Error("expected error");
    } catch (err) {
      expect(err).toBeInstanceOf(AiApiError);
      const apiErr = err as AiApiError;
      expect(apiErr.provider).toBe("google");
      expect(apiErr.status).toBe(403);
      expect(apiErr.code).toBe("PERMISSION_DENIED");
    }
  });
});
