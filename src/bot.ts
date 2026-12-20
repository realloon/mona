import { runAgentTurn } from "./agent/runner.ts";
import type { DeepSeekClient } from "./deepseek/client.ts";
import { createMutex } from "./fs.ts";
import type { Logger } from "./logger.ts";
import type { ModelRegistry } from "./models.ts";
import type { QQApiClient } from "./qq/client.ts";
import type { QQGateway } from "./qq/gateway.ts";
import type { C2CAttachment, C2CMessageCreateEvent, UploadC2CMediaRequest } from "./qq/types.ts";
import { formatLocalDateTime } from "./schedule/cron.ts";
import type { ScheduleJob, ScheduleStore } from "./schedule/store.ts";
import { saveMediaFile, type SessionStore } from "./session/store.ts";
import type { StoredUserContentPart } from "./session/types.ts";
import type { ScheduleToolContext, SendImageToolContext, SpeakToolContext, ToolCall, ToolDefinition, ToolOutput, WebToolContext } from "./tools/index.ts";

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
  logger: Logger;
}

export interface RegisterC2CChatOptions extends C2CExecutorOptions {
  gateway: QQGateway;
  maxSeenIds?: number;
  fetchFn?: typeof fetch;
}

const MAX_PASSIVE_REPLIES = 5;
const MAX_REPLY_BUBBLES = 2;
const IMAGE_MIME_MAP: Record<string, { mime: string; ext: string }> = {
  "image/jpeg": { mime: "image/jpeg", ext: "jpg" },
  "image/jpg": { mime: "image/jpeg", ext: "jpg" },
  "image/png": { mime: "image/png", ext: "png" },
  "image/gif": { mime: "image/gif", ext: "gif" },
  "image/webp": { mime: "image/webp", ext: "webp" },
};

const BLOCK_START_RE = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+|^[ \t]*\||^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const HEADING_RE = /^ {0,3}#{1,6}[ \t]+/;
const BLOCKQUOTE_RE = /^[ \t]*>/;

function parseImageAttachment(att: C2CAttachment) {
  const rawUrl = att.url?.trim();
  const matched = IMAGE_MIME_MAP[att.content_type?.split(";")[0]?.trim().toLowerCase() ?? ""];
  if (!rawUrl || !matched) return null;
  const url = /^https?:\/\//.test(rawUrl) ? rawUrl : rawUrl.startsWith("//") ? `https:${rawUrl}` : `https://${rawUrl}`;
  return { url, contentType: matched.mime, ext: matched.ext, filename: att.filename?.trim() || `image.${matched.ext}` };
}

function matchFenceOpen(line: string): { char: "`" | "~"; length: number } | null {
  const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!m) return null;
  const char = m[1]![0] as "`" | "~";
  return char === "`" && m[2]!.includes("`") ? null : { char, length: m[1]!.length };
}

const isFenceClose = (line: string, f: { char: "`" | "~"; length: number }) => {
  const m = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  return Boolean(m && m[1]![0] === f.char && m[1]!.length >= f.length);
};

export function splitReplyBubbles(text: string, maxBubbles = MAX_REPLY_BUBBLES): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (maxBubbles <= 1) return [trimmed];

  const lines = trimmed.split(/\r?\n/);
  const paragraphs: string[] = [];
  const units: string[] = [];
  let para: string[] = [];
  let fenceLines: string[] = [];
  let fence: { char: "`" | "~"; length: number } | null = null;

  for (const line of lines) {
    if (fence) {
      para.push(line);
      fenceLines.push(line);
      if (isFenceClose(line, fence)) {
        units.push(fenceLines.join("\n").trimEnd());
        fence = null;
        fenceLines = [];
      }
      continue;
    }
    if (!line.trim()) {
      if (para.length) { paragraphs.push(para.join("\n").trimEnd()); para = []; }
      continue;
    }
    const opened = matchFenceOpen(line);
    if (opened) {
      fence = opened;
      fenceLines = [line];
    } else {
      units.push(line.trimEnd());
    }
    para.push(line);
  }
  if (para.length) paragraphs.push(para.join("\n").trimEnd());
  if (fenceLines.length) units.push(fenceLines.join("\n").trimEnd());

  if (paragraphs.length > maxBubbles) return [trimmed];
  if (paragraphs.length > 1) return paragraphs;

  const keepSingleLine =
    units.some((u) => BLOCK_START_RE.test(u)) || HEADING_RE.test(units[0]!) || units.every((u) => BLOCKQUOTE_RE.test(u));
  return units.length > 1 && units.length <= maxBubbles && !keepSingleLine ? units : [trimmed];
}

const formatModelList = (models: ModelRegistry, currentName?: string) =>
  models.listModels().map((m) => `- \`${m.name}\` (${m.provider} / ${m.modelId})${m.name === currentName ? " [当前]" : ""}`).join("\n");

const chatLocksByStore = new WeakMap<SessionStore, Map<string, ReturnType<typeof createMutex>>>();

function withChatLock<T>(sessionStore: SessionStore, chatKey: string, fn: () => Promise<T>): Promise<T> {
  let map = chatLocksByStore.get(sessionStore);
  if (!map) {
    map = new Map();
    chatLocksByStore.set(sessionStore, map);
  }
  let lock = map.get(chatKey);
  if (!lock) {
    lock = createMutex();
    map.set(chatKey, lock);
  }
  return lock(fn);
}

export async function runC2CAgentTurn(
  opts: C2CExecutorOptions & { openid: string; userContent: StoredUserContentPart[]; msgId?: string; now?: () => Date },
): Promise<void> {
  const chatKey = `c2c:${opts.openid}`;
  return withChatLock(opts.sessionStore, chatKey, () => runC2CAgentTurnUnlocked(opts, chatKey));
}

async function runC2CAgentTurnUnlocked(
  opts: C2CExecutorOptions & { openid: string; userContent: StoredUserContentPart[]; msgId?: string; now?: () => Date },
  chatKey: string,
): Promise<void> {
  const { apiClient, models, deepseek, sessionStore, scheduleStore, logger, openid, userContent, msgId, now } = opts;
  const workspace = opts.workspace ?? sessionStore.monaHome;
  const isPassive = msgId !== undefined;
  const sessionId = await sessionStore.getOrCreateActiveSession(chatKey);
  const activeModel = models.resolveModel(await sessionStore.getActiveModel(chatKey));

  let nextSeq = 1;
  let directMessagesSent = 0;
  const deferredTexts: string[] = [];
  const replyMeta = () => {
    if (isPassive && nextSeq <= MAX_PASSIVE_REPLIES) {
      const seq = nextSeq++;
      return { ref: { msg_id: msgId, msg_seq: seq }, mode: `passive#${seq}` };
    }
    return { ref: {}, mode: isPassive ? "active-fallback" : "active" };
  };

  const sendMarkdown = async (content: string, kind: "interim" | "final") => {
    const { ref, mode } = replyMeta();
    const sent = await apiClient.sendC2CMessage(openid, { content, ...ref });
    directMessagesSent += 1;
    logger.debug(`[bot] Sent ${kind} reply (replyId=${sent.id}, mode=${mode}, chars=${content.length})`);
  };

  const uploadAndSendMedia = async (req: UploadC2CMediaRequest, label: string) => {
    const uploaded = await apiClient.uploadC2CMedia(openid, req);
    const { ref, mode } = replyMeta();
    const sent = await apiClient.sendC2CMediaMessage(openid, { file_info: uploaded.file_info, ...ref });
    directMessagesSent += 1;
    logger.info(`[bot] -> ${label}`);
    logger.debug(`[bot] Sent media (replyId=${sent.id}, mode=${mode})`);
  };

  const speak: SpeakToolContext = {
    synthesizeSpeech: (text, voice, signal) =>
      deepseek.synthesizeSpeech({ text, voice_id: voice, format: "pcm", filter_markdown: true }, { signal }),
    sendVoice: (silkData, durationMs) =>
      uploadAndSendMedia(
        { file_type: 3, file_name: "voice.silk", file_data: Buffer.from(silkData).toString("base64"), srv_send_msg: false },
        `voice (${(durationMs / 1000).toFixed(1)}s, ${silkData.byteLength}B)`,
      ),
  };

  const sendImage: SendImageToolContext = {
    sendImage: (src) =>
      uploadAndSendMedia(
        src.kind === "data"
          ? { file_type: 1, file_name: src.filename, file_data: Buffer.from(src.data).toString("base64"), srv_send_msg: false }
          : { file_type: 1, url: src.url, srv_send_msg: false },
        `image (${src.kind === "data" ? `${src.filename}, ${src.data.byteLength}B` : src.url})`,
      ),
  };

  const schedule: ScheduleToolContext | undefined = scheduleStore && {
    create: (p) =>
      p.cron !== undefined
        ? scheduleStore.create({ openid, cron: p.cron, prompt: p.prompt })
        : scheduleStore.create({ openid, delaySeconds: p.delaySeconds, prompt: p.prompt }),
    list: () => scheduleStore.list(openid),
    delete: (id) => scheduleStore.delete(id, openid),
  };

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
      tools: opts.tools,
      speak,
      sendImage,
      schedule,
      web,
      onText: async (text) => {
        if (!isPassive || nextSeq < MAX_PASSIVE_REPLIES) await sendMarkdown(text, "interim");
        else deferredTexts.push(text);
      },
      executeTool: opts.executeTool,
      maxRounds: opts.maxRounds,
      now,
      logger,
    });

    const pending = [...deferredTexts];
    if (result.text) pending.push(result.text);
    if (result.hitMaxRounds && isPassive) pending.push("已达到单轮工具调用上限，请继续告诉我下一步。");

    if (pending.length > 0) {
      replyContent = pending.join("\n\n");
      splitFinalReply = deferredTexts.length === 0 && !result.hitMaxRounds;
    } else if (directMessagesSent === 0 && isPassive) {
      replyContent = "（模型未返回有效文本内容）";
    }
  } catch (err) {
    logger.error(`[bot] Agent turn failed for openid=${openid} (msgId=${msgId ?? "active"})`, err);
    if (!isPassive) return;
    replyContent = [...deferredTexts, "抱歉，请求模型时出了点问题，请稍后再试。"].join("\n\n");
  }

  if (replyContent === null) return;
  const remainingSlots = isPassive ? MAX_PASSIVE_REPLIES - nextSeq + 1 : MAX_REPLY_BUBBLES;
  const maxBubbles = splitFinalReply && remainingSlots >= MAX_REPLY_BUBBLES ? MAX_REPLY_BUBBLES : 1;
  for (const bubble of splitReplyBubbles(replyContent, maxBubbles)) {
    await sendMarkdown(bubble, "final");
  }
}

export async function runScheduledJob(options: C2CExecutorOptions, job: ScheduleJob, triggeredAt: Date): Promise<void> {
  await runC2CAgentTurn({
    ...options,
    openid: job.openid,
    userContent: [{ type: "text", text: `[Scheduled task ${job.id} triggered at ${formatLocalDateTime(triggeredAt)}]\n${job.prompt}` }],
    now: () => triggeredAt,
  });
}

export function registerC2CChatHandler(options: RegisterC2CChatOptions): () => void {
  const { gateway, apiClient, models, sessionStore, logger, maxSeenIds = 1000, fetchFn = fetch } = options;
  const seenMsgIds = new Set<string>();

  return gateway.on("C2C_MESSAGE_CREATE", async (event: C2CMessageCreateEvent) => {
    if (seenMsgIds.has(event.id)) return;
    seenMsgIds.add(event.id);
    if (seenMsgIds.size > maxSeenIds) seenMsgIds.delete(seenMsgIds.values().next().value!);

    const openid = event.author.user_openid ?? event.author.id;
    if (!openid) { logger.warn("[bot] Received C2C_MESSAGE_CREATE without author openid", event); return; }

    const userText = event.content.trim();
    const images = (event.attachments ?? []).map(parseImageAttachment).filter((x) => x !== null);
    const chatKey = `c2c:${openid}`;
    logger.info(`[bot] <- ${JSON.stringify(userText)}${images.length ? ` (+${images.length} image)` : ""}`);
    logger.debug(`[bot] C2C event openid=${openid} msgId=${event.id}`);

    const reply = (content: string) => apiClient.sendC2CMessage(openid, { content, msg_id: event.id });

    if (!userText && images.length === 0) {
      await reply("目前支持文字和图片消息，发一段文字或图片跟我聊聊吧。");
      return;
    }

    if (images.length === 0 && userText.toLowerCase() === "/new") {
      await withChatLock(sessionStore, chatKey, async () => {
        const id = await sessionStore.resetSession(chatKey);
        logger.info(`[bot] New session: ${id}`);
        await reply(`上下文已重置，新会话：${id}`);
      });
      return;
    }

    const modelMatch = images.length === 0 ? /^\/model(?:\s+(.+))?$/i.exec(userText) : null;
    if (modelMatch) {
      await withChatLock(sessionStore, chatKey, async () => {
        const target = modelMatch[1]?.trim();
        const current = models.resolveModel(await sessionStore.getActiveModel(chatKey));
        if (!target) {
          await reply(`当前模型：\`${current.name}\` (${current.provider} / ${current.modelId})\n\n可用模型：\n${formatModelList(models, current.name)}\n\n发送 \`/model <名称>\` 切换模型。`);
        } else if (!models.hasModel(target)) {
          await reply(`未找到模型：\`${target}\`\n\n可用模型：\n${formatModelList(models, current.name)}`);
        } else {
          await sessionStore.setActiveModel(chatKey, target);
          const sel = models.getModel(target);
          logger.info(`[bot] Model -> ${sel.name}`);
          await reply(`已切换模型为 \`${sel.name}\` (${sel.provider} / ${sel.modelId})`);
        }
      });
      return;
    }

    const userContent: StoredUserContentPart[] = userText ? [{ type: "text", text: userText }] : [];
    if (images.length > 0) {
      try {
        const saved = await Promise.all(
          images.map(async (img) => {
            const res = await fetchFn(img.url, { signal: AbortSignal.timeout(30_000) });
            if (!res.ok) throw new Error(`Failed to download QQ image (HTTP ${res.status}): ${img.url}`);
            const data = new Uint8Array(await res.arrayBuffer());
            if (data.byteLength === 0 || data.byteLength > 64 * 1024 * 1024) {
              throw new Error(`Invalid QQ image size (${data.byteLength} bytes): ${img.url}`);
            }
            const path = await saveMediaFile(sessionStore.monaHome, data, img.ext);
            logger.debug(`[bot] Saved QQ image ${img.filename} -> ${path} (${data.byteLength} bytes)`);
            return { type: "image" as const, path, mediaType: img.contentType };
          }),
        );
        userContent.push(...saved);
      } catch (err) {
        logger.error(`[bot] Failed to process image attachment(s) for msgId=${event.id}`, err);
        await reply("抱歉，读取图片时出了点问题，请稍后再试。");
        return;
      }
    }

    await runC2CAgentTurn({ ...options, openid, userContent, msgId: event.id });
  });
}
