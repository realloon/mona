import { runAgentTurn } from "./agent/runner.ts";
import type { DeepSeekClient } from "./deepseek/client.ts";
import { saveMediaFile } from "./media/store.ts";
import type { ModelRegistry } from "./models.ts";
import type { QQApiClient } from "./qq/client.ts";
import type { QQGateway, QQGatewayLogger } from "./qq/gateway.ts";
import type { C2CAttachment, C2CMessageCreateEvent } from "./qq/types.ts";
import { formatLocalDateTime } from "./schedule/cron.ts";
import type { ScheduleJob, ScheduleStore } from "./schedule/store.ts";
import type { SessionStore } from "./session/store.ts";
import type { StoredUserContentPart } from "./session/types.ts";
import type {
  ScheduleToolContext,
  SendImageToolContext,
  SpeakToolContext,
  ToolCall,
  ToolDefinition,
  ToolOutput,
  WebToolContext,
} from "./tools/index.ts";

export interface C2CExecutorOptions {
  apiClient: QQApiClient;
  models: ModelRegistry;
  deepseek: DeepSeekClient;
  sessionStore: SessionStore;
  scheduleStore?: ScheduleStore;
  workspace?: string;
  tools?: readonly ToolDefinition[];
  executeTool?: (call: ToolCall, workspace: string) => Promise<ToolOutput>;
  maxRounds?: number;
  logger: QQGatewayLogger;
}

export interface RegisterC2CChatOptions extends C2CExecutorOptions {
  gateway: QQGateway;
  maxSeenIds?: number;
  fetchFn?: typeof fetch;
}

const EMPTY_INPUT_REPLY = "目前支持文字和图片消息，发一段文字或图片跟我聊聊吧。";
const IMAGE_DOWNLOAD_ERROR_REPLY = "抱歉，读取图片时出了点问题，请稍后再试。";
const EMPTY_MODEL_REPLY = "（模型未返回有效文本内容）";
const MAX_ROUNDS_REPLY = "已达到单轮工具调用上限，请继续告诉我下一步。";
const ERROR_FALLBACK_REPLY = "抱歉，请求模型时出了点问题，请稍后再试。";
const NEW_SESSION_COMMAND = "/new";
const MODEL_COMMAND = "/model";
const MAX_PASSIVE_REPLIES = 5;
const MAX_REPLY_BUBBLES = 2;
const MAX_IMAGE_BYTES = 64 * 1024 * 1024;
const IMAGE_DOWNLOAD_TIMEOUT_MS = 30_000;

const IMAGE_MIME_MAP: Record<string, { mime: string; ext: string }> = {
  "image/jpeg": { mime: "image/jpeg", ext: "jpg" },
  "image/jpg": { mime: "image/jpeg", ext: "jpg" },
  "image/png": { mime: "image/png", ext: "png" },
  "image/gif": { mime: "image/gif", ext: "gif" },
  "image/webp": { mime: "image/webp", ext: "webp" },
};

interface NormalizedImageAttachment {
  url: string;
  contentType: string;
  ext: string;
  filename: string;
}

function normalizeAttachmentUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    return trimmed;
  }
  if (trimmed.startsWith("//")) {
    return `https:${trimmed}`;
  }
  return `https://${trimmed}`;
}

function parseImageAttachment(attachment: C2CAttachment): NormalizedImageAttachment | null {
  if (!attachment.url?.trim()) return null;
  const rawMime = attachment.content_type?.split(";")[0]?.trim().toLowerCase() ?? "";
  const matched = IMAGE_MIME_MAP[rawMime];
  if (!matched) return null;

  const filename = attachment.filename?.trim() || `image.${matched.ext}`;
  return {
    url: normalizeAttachmentUrl(attachment.url),
    contentType: matched.mime,
    ext: matched.ext,
    filename,
  };
}

function matchFenceOpen(line: string): { char: "`" | "~"; length: number } | null {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return null;
  const marker = match[1]!;
  const info = match[2] ?? "";
  const char = marker[0] as "`" | "~";
  if (char === "`" && info.includes("`")) {
    return null;
  }
  return { char, length: marker.length };
}

function isFenceClose(line: string, fence: { char: "`" | "~"; length: number }): boolean {
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  if (!match) return false;
  const marker = match[1]!;
  return marker[0] === fence.char && marker.length >= fence.length;
}

const LIST_ITEM_RE = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/;
const HEADING_RE = /^ {0,3}#{1,6}[ \t]+/;
const BLOCKQUOTE_RE = /^[ \t]*>/;
const TABLE_ROW_RE = /^[ \t]*\|/;
const HR_RE = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;

function shouldKeepSingleNewlineTogether(units: readonly string[]): boolean {
  if (units.some((u) => LIST_ITEM_RE.test(u) || TABLE_ROW_RE.test(u) || HR_RE.test(u))) {
    return true;
  }
  if (HEADING_RE.test(units[0]!)) {
    return true;
  }
  if (units.every((u) => BLOCKQUOTE_RE.test(u))) {
    return true;
  }
  return false;
}

function splitFenceAwareUnits(lines: readonly string[]): string[] {
  const units: string[] = [];
  let fence: { char: "`" | "~"; length: number } | null = null;
  let fenceLines: string[] = [];

  for (const line of lines) {
    if (fence) {
      fenceLines.push(line);
      if (isFenceClose(line, fence)) {
        units.push(fenceLines.join("\n").trimEnd());
        fence = null;
        fenceLines = [];
      }
      continue;
    }

    const opened = matchFenceOpen(line);
    if (opened) {
      fence = opened;
      fenceLines = [line];
      continue;
    }

    const trimmedLine = line.trimEnd();
    if (trimmedLine.trim().length > 0) {
      units.push(trimmedLine);
    }
  }

  if (fenceLines.length > 0) {
    units.push(fenceLines.join("\n").trimEnd());
  }

  return units;
}

export function splitReplyBubbles(text: string, maxBubbles = MAX_REPLY_BUBBLES): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (maxBubbles <= 1) return [trimmed];

  const lines = trimmed.split(/\r?\n/);
  const paragraphs: string[] = [];
  let current: string[] = [];
  let fence: { char: "`" | "~"; length: number } | null = null;

  for (const line of lines) {
    if (fence) {
      current.push(line);
      if (isFenceClose(line, fence)) {
        fence = null;
      }
      continue;
    }

    if (line.trim().length === 0) {
      if (current.length > 0) {
        paragraphs.push(current.join("\n").trimEnd());
        current = [];
      }
      continue;
    }

    const opened = matchFenceOpen(line);
    if (opened) {
      fence = opened;
    }
    current.push(line);
  }

  if (current.length > 0) {
    paragraphs.push(current.join("\n").trimEnd());
  }

  if (paragraphs.length > maxBubbles) {
    return [trimmed];
  }
  if (paragraphs.length > 1) {
    return paragraphs;
  }

  const units = splitFenceAwareUnits(lines);
  if (units.length <= 1 || units.length > maxBubbles || shouldKeepSingleNewlineTogether(units)) {
    return [trimmed];
  }

  return units;
}

function formatModelListLines(models: ModelRegistry, currentName?: string): string {
  return models
    .listModels()
    .map((info) => {
      const marker = info.name === currentName ? " [当前]" : "";
      return `- \`${info.name}\` (${info.provider} / ${info.modelId})${marker}`;
    })
    .join("\n");
}

function parseModelCommand(text: string): { matched: true; target?: string } | { matched: false } {
  const trimmed = text.trim();
  if (trimmed.toLowerCase() === MODEL_COMMAND) {
    return { matched: true };
  }
  const match = /^\/model\s+(.+)$/i.exec(trimmed);
  if (!match) {
    return { matched: false };
  }
  return { matched: true, target: match[1]!.trim() };
}

export async function runC2CAgentTurn(
  options: C2CExecutorOptions & {
    openid: string;
    userContent: StoredUserContentPart[];
    msgId?: string;
    now?: () => Date;
  },
): Promise<void> {
  const {
    apiClient,
    models,
    deepseek,
    sessionStore,
    scheduleStore,
    workspace = sessionStore.monaHome,
    tools,
    executeTool,
    maxRounds,
    logger,
    openid,
    userContent,
    msgId,
    now,
  } = options;

  const isPassive = msgId !== undefined;
  const chatKey = `c2c:${openid}`;
  const sessionId = await sessionStore.getOrCreateActiveSession(chatKey);
  const preferredModel = await sessionStore.getActiveModel(chatKey);
  const activeModel = models.resolveModel(preferredModel);

  let nextSeq = 1;
  let directMessagesSent = 0;
  const deferredTexts: string[] = [];

  const sendMarkdown = async (content: string, kind: "interim" | "final") => {
    const seq = isPassive ? nextSeq++ : undefined;
    const sent = await apiClient.sendC2CMessage(openid, {
      content,
      ...(msgId !== undefined ? { msg_id: msgId, msg_seq: seq } : {}),
    });
    directMessagesSent += 1;
    logger.info(
      `[bot] Sent ${kind} reply to ${openid} (replyId=${sent.id}, mode=${isPassive ? `passive#${seq}` : "active"}, chars=${content.length})`,
    );
  };

  const speak: SpeakToolContext = {
    synthesizeSpeech: (text, voice, signal) =>
      deepseek.synthesizeSpeech(
        { text, voice_id: voice, format: "pcm", filter_markdown: true },
        { signal },
      ),
    sendVoice: async (silkData, durationMs) => {
      const uploaded = await apiClient.uploadC2CMedia(openid, {
        file_type: 3,
        file_name: "voice.silk",
        file_data: Buffer.from(silkData).toString("base64"),
        srv_send_msg: false,
      });
      const seq = isPassive ? nextSeq++ : undefined;
      const sent = await apiClient.sendC2CMediaMessage(openid, {
        file_info: uploaded.file_info,
        ...(msgId !== undefined ? { msg_id: msgId, msg_seq: seq } : {}),
      });
      directMessagesSent += 1;
      logger.info(
        `[bot] Sent voice to ${openid} (replyId=${sent.id}, mode=${isPassive ? `passive#${seq}` : "active"}, duration=${(durationMs / 1000).toFixed(1)}s, bytes=${silkData.byteLength})`,
      );
    },
  };

  const sendImage: SendImageToolContext = {
    sendImage: async (source) => {
      const uploaded =
        source.kind === "data"
          ? await apiClient.uploadC2CMedia(openid, {
              file_type: 1,
              file_name: source.filename,
              file_data: Buffer.from(source.data).toString("base64"),
              srv_send_msg: false,
            })
          : await apiClient.uploadC2CMedia(openid, {
              file_type: 1,
              url: source.url,
              srv_send_msg: false,
            });
      const seq = isPassive ? nextSeq++ : undefined;
      const sent = await apiClient.sendC2CMediaMessage(openid, {
        file_info: uploaded.file_info,
        ...(msgId !== undefined ? { msg_id: msgId, msg_seq: seq } : {}),
      });
      directMessagesSent += 1;
      logger.info(
        `[bot] Sent image to ${openid} (replyId=${sent.id}, mode=${isPassive ? `passive#${seq}` : "active"}, source=${source.kind === "data" ? `${source.filename} (${source.data.byteLength}B)` : source.url})`,
      );
    },
  };

  const schedule: ScheduleToolContext | undefined = scheduleStore
    ? {
        create: (params) =>
          params.cron !== undefined
            ? scheduleStore.create({ openid, cron: params.cron, prompt: params.prompt })
            : scheduleStore.create({
                openid,
                delaySeconds: params.delaySeconds,
                prompt: params.prompt,
              }),
        list: () => scheduleStore.list(openid),
        delete: (id) => scheduleStore.delete(id, openid),
      }
    : undefined;

  const web: WebToolContext = {
    searchWeb: (params, signal) => deepseek.searchWeb(params, { signal }),
    fetchWeb: (params, signal) => deepseek.fetchWeb(params, { signal }),
  };

  let replyContent: string | null = null;
  let splitFinalReply = false;

  try {
    const result = await runAgentTurn({
      model: activeModel.model,
      sessionStore,
      sessionId,
      userContent,
      qqMsgId: msgId,
      workspace,
      tools,
      speak,
      sendImage,
      schedule,
      web,
      onText: async (text) => {
        if (!isPassive || nextSeq < MAX_PASSIVE_REPLIES) {
          await sendMarkdown(text, "interim");
        } else {
          deferredTexts.push(text);
        }
      },
      executeTool,
      maxRounds,
      now,
      logger,
    });

    const pendingParts = [...deferredTexts];
    if (result.text) {
      pendingParts.push(result.text);
    }

    if (pendingParts.length > 0) {
      replyContent = pendingParts.join("\n\n");
      splitFinalReply = deferredTexts.length === 0;
    } else if (result.hitMaxRounds && isPassive) {
      replyContent = MAX_ROUNDS_REPLY;
    } else if (directMessagesSent === 0 && isPassive) {
      replyContent = EMPTY_MODEL_REPLY;
    }
  } catch (err) {
    logger.error(`[bot] Agent turn failed for openid=${openid} (msgId=${msgId ?? "active"})`, err);
    if (!isPassive) {
      return;
    }
    replyContent =
      deferredTexts.length > 0
        ? [...deferredTexts, ERROR_FALLBACK_REPLY].join("\n\n")
        : ERROR_FALLBACK_REPLY;
  }

  if (replyContent === null) {
    return;
  }

  const remainingPassiveSlots = isPassive ? MAX_PASSIVE_REPLIES - nextSeq + 1 : MAX_REPLY_BUBBLES;
  const maxBubbles = splitFinalReply ? Math.min(MAX_REPLY_BUBBLES, remainingPassiveSlots) : 1;
  const bubbles = splitReplyBubbles(replyContent, maxBubbles);
  for (const bubble of bubbles) {
    await sendMarkdown(bubble, "final");
  }
}

export async function runScheduledJob(
  options: C2CExecutorOptions,
  job: ScheduleJob,
  triggeredAt: Date,
): Promise<void> {
  const triggerText = `[Scheduled task ${job.id} triggered at ${formatLocalDateTime(triggeredAt)}]\n${job.prompt}`;
  await runC2CAgentTurn({
    ...options,
    openid: job.openid,
    userContent: [{ type: "text", text: triggerText }],
    now: () => triggeredAt,
  });
}

export function registerC2CChatHandler(options: RegisterC2CChatOptions): () => void {
  const {
    gateway,
    apiClient,
    models,
    sessionStore,
    logger,
    maxSeenIds = 1000,
    fetchFn = fetch,
  } = options;
  const seenMsgIds = new Set<string>();

  return gateway.on("C2C_MESSAGE_CREATE", async (event: C2CMessageCreateEvent) => {
    if (seenMsgIds.has(event.id)) {
      logger.debug(`[bot] Skipping duplicate C2C message id=${event.id}`);
      return;
    }

    seenMsgIds.add(event.id);
    if (seenMsgIds.size > maxSeenIds) {
      const oldest = seenMsgIds.values().next().value;
      if (oldest !== undefined) {
        seenMsgIds.delete(oldest);
      }
    }

    const openid = event.author.user_openid ?? event.author.id;
    if (!openid) {
      logger.warn("[bot] Received C2C_MESSAGE_CREATE without author openid", event);
      return;
    }

    const userText = event.content.trim();
    const imageAttachments = (event.attachments ?? [])
      .map(parseImageAttachment)
      .filter((item): item is NormalizedImageAttachment => item !== null);
    const chatKey = `c2c:${openid}`;
    logger.info(
      `[bot] C2C message from ${openid} (msgId=${event.id}, images=${imageAttachments.length}): ${JSON.stringify(userText)}`,
    );

    if (!userText && imageAttachments.length === 0) {
      await apiClient.sendC2CMessage(openid, {
        content: EMPTY_INPUT_REPLY,
        msg_id: event.id,
      });
      return;
    }

    if (imageAttachments.length === 0 && userText.toLowerCase() === NEW_SESSION_COMMAND) {
      const newSessionId = await sessionStore.resetSession(chatKey);
      logger.info(`[bot] Reset session for ${chatKey} -> ${newSessionId}`);
      await apiClient.sendC2CMessage(openid, {
        content: `上下文已重置，新会话：${newSessionId}`,
        msg_id: event.id,
      });
      return;
    }

    if (imageAttachments.length === 0) {
      const modelCmd = parseModelCommand(userText);
      if (modelCmd.matched) {
        if (!modelCmd.target) {
          const current = models.resolveModel(await sessionStore.getActiveModel(chatKey));
          const list = formatModelListLines(models, current.name);
          await apiClient.sendC2CMessage(openid, {
            content: `当前模型：\`${current.name}\` (${current.provider} / ${current.modelId})\n\n可用模型：\n${list}\n\n发送 \`/model <名称>\` 切换模型。`,
            msg_id: event.id,
          });
          return;
        }

        if (!models.hasModel(modelCmd.target)) {
          const current = models.resolveModel(await sessionStore.getActiveModel(chatKey));
          const list = formatModelListLines(models, current.name);
          await apiClient.sendC2CMessage(openid, {
            content: `未找到模型：\`${modelCmd.target}\`\n\n可用模型：\n${list}`,
            msg_id: event.id,
          });
          return;
        }

        await sessionStore.setActiveModel(chatKey, modelCmd.target);
        const selected = models.getModel(modelCmd.target);
        logger.info(
          `[bot] Switched model for ${chatKey} -> ${selected.name} (${selected.provider}/${selected.modelId})`,
        );
        await apiClient.sendC2CMessage(openid, {
          content: `已切换模型为 \`${selected.name}\` (${selected.provider} / ${selected.modelId})`,
          msg_id: event.id,
        });
        return;
      }
    }

    const userContent: StoredUserContentPart[] = [];
    if (userText) {
      userContent.push({ type: "text", text: userText });
    }

    if (imageAttachments.length > 0) {
      try {
        const savedImages = await Promise.all(
          imageAttachments.map(async (image) => {
            const res = await fetchFn(image.url, {
              signal: AbortSignal.timeout(IMAGE_DOWNLOAD_TIMEOUT_MS),
            });
            if (!res.ok) {
              throw new Error(`Failed to download QQ image (HTTP ${res.status}): ${image.url}`);
            }

            const data = new Uint8Array(await res.arrayBuffer());
            if (data.byteLength === 0) {
              throw new Error(`Downloaded QQ image is empty: ${image.url}`);
            }
            if (data.byteLength > MAX_IMAGE_BYTES) {
              throw new Error(`Image exceeds 64 MiB limit (${data.byteLength} bytes)`);
            }

            const savedPath = await saveMediaFile(sessionStore.monaHome, data, image.ext);
            logger.info(
              `[bot] Saved QQ image ${image.filename} -> ${savedPath} (${data.byteLength} bytes)`,
            );
            return {
              type: "image" as const,
              path: savedPath,
              mediaType: image.contentType,
            };
          }),
        );
        userContent.push(...savedImages);
      } catch (err) {
        logger.error(`[bot] Failed to process image attachment(s) for msgId=${event.id}`, err);
        await apiClient.sendC2CMessage(openid, {
          content: IMAGE_DOWNLOAD_ERROR_REPLY,
          msg_id: event.id,
        });
        return;
      }
    }

    await runC2CAgentTurn({
      ...options,
      openid,
      userContent,
      msgId: event.id,
    });
  });
}
