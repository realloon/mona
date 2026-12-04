import { encode as encodeSilk } from "silk-wasm";
import type { TtsVoiceId } from "../deepseek/types.ts";
import { parseObject, rejectUnknownProperties, requiredString } from "./args.ts";
import type { FunctionToolDefinition, ToolCall } from "./types.ts";

export const SPEAK_TOOL_NAME = "speak";
const TTS_SAMPLE_RATE = 24_000;
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const VALID_VOICES = new Set<TtsVoiceId>(["stella", "tide"]);

export interface SpeakToolContext {
  synthesizeSpeech(text: string, voice: TtsVoiceId, signal?: AbortSignal): Promise<Uint8Array>;
  sendVoice(silkData: Uint8Array, durationMs: number): Promise<void>;
}

export const speakToolDefinition: FunctionToolDefinition = {
  type: "function",
  name: SPEAK_TOOL_NAME,
  description:
    "Synthesize speech and send a voice message directly to the user in QQ. Do not repeat the same spoken text verbatim in your text reply unless extra visual details (such as links, lists, or code) are needed.",
  parameters: {
    type: "object",
    properties: {
      text: {
        type: "string",
        description: "The spoken text to synthesize and send as a QQ voice message.",
      },
      voice: {
        type: "string",
        enum: ["stella", "tide"],
        description: "Voice preset: 'stella' (female, default) or 'tide' (male).",
      },
    },
    required: ["text"],
    additionalProperties: false,
  },
};

export async function executeSpeakTool(
  call: ToolCall,
  context: SpeakToolContext | undefined,
  signal?: AbortSignal,
): Promise<string> {
  if (!context) {
    throw new Error("speak is unavailable in this environment");
  }

  const root = parseObject(call.arguments, SPEAK_TOOL_NAME);
  rejectUnknownProperties(root, SPEAK_TOOL_NAME, ["text", "voice"]);
  const text = requiredString(root, SPEAK_TOOL_NAME, "text").trim();
  if (!text) {
    throw new Error("speak field 'text' must not be empty");
  }

  let voice: TtsVoiceId = "stella";
  if ("voice" in root && root.voice !== undefined) {
    if (typeof root.voice !== "string" || !VALID_VOICES.has(root.voice as TtsVoiceId)) {
      throw new Error("speak field 'voice' must be 'stella' or 'tide'");
    }
    voice = root.voice as TtsVoiceId;
  }

  const pcm = await context.synthesizeSpeech(text, voice, signal);
  if (pcm.byteLength === 0) {
    throw new Error("TTS returned empty audio");
  }

  const encoded = await encodeSilk(pcm, TTS_SAMPLE_RATE);
  if (encoded.data.byteLength > MAX_UPLOAD_BYTES) {
    throw new Error("encoded voice exceeds QQ 5 MiB direct upload limit");
  }

  await context.sendVoice(encoded.data, encoded.duration);
  const seconds = (encoded.duration / 1000).toFixed(1);
  return `Sent voice message (${seconds}s, ${voice})`;
}
