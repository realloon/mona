export const OpCode = {
  DISPATCH: 0,
  HEARTBEAT: 1,
  IDENTIFY: 2,
  RESUME: 6,
  RECONNECT: 7,
  INVALID_SESSION: 9,
  HELLO: 10,
  HEARTBEAT_ACK: 11,
} as const;

export type OpCodeValue = (typeof OpCode)[keyof typeof OpCode];

export const Intents = {
  GROUP_AND_C2C_EVENT: 1 << 25,
} as const;

export interface GatewayPayload<T = unknown> {
  op: number;
  d?: T;
  s?: number | null;
  t?: string | null;
  id?: string;
}

export interface HelloEventData {
  heartbeat_interval: number;
}

export interface ReadyEventData {
  version: number;
  session_id: string;
  user: {
    id: string;
    username: string;
    bot: boolean;
  };
  shard?: [number, number];
}

export interface C2CAuthor {
  id?: string;
  user_openid?: string;
  union_openid?: string;
  username?: string;
  bot?: boolean;
}

export interface C2CAttachment {
  content_type: string;
  filename?: string;
  url: string;
  size?: number;
  width?: number;
  height?: number;
}

export interface C2CMessageCreateEvent {
  id: string;
  author: C2CAuthor;
  content: string;
  timestamp: string;
  attachments?: C2CAttachment[];
  message_scene?: {
    source?: string;
    ext?: string[];
  };
}

export interface GatewayEventMap {
  READY: ReadyEventData;
  RESUMED: unknown;
  C2C_MESSAGE_CREATE: C2CMessageCreateEvent;
}

export interface SendC2CMessageRequest {
  content: string;
  msg_id?: string;
  msg_seq?: number;
  event_id?: string;
}

export interface SendC2CMarkdownPayload {
  msg_type: 2;
  markdown: {
    content: string;
  };
  msg_id?: string;
  msg_seq?: number;
  event_id?: string;
}

export type UploadC2CMediaRequest =
  | {
      file_type: 1 | 2 | 3 | 4;
      file_data: string;
      srv_send_msg: false;
      file_name?: string;
    }
  | {
      file_type: 1 | 2 | 3 | 4;
      url: string;
      srv_send_msg: false;
    };

export interface UploadC2CMediaResponse {
  file_uuid: string;
  file_info: string;
  ttl: number;
  id?: string;
}

export interface SendC2CMediaRequest {
  file_info: string;
  msg_id?: string;
  msg_seq?: number;
  event_id?: string;
}

export interface SendC2CMediaPayload {
  msg_type: 7;
  media: {
    file_info: string;
  };
  msg_id?: string;
  msg_seq?: number;
  event_id?: string;
}

export interface SendC2CMessageResponse {
  id: string;
  timestamp: string;
}

export interface GatewayUrlResponse {
  url: string;
}

export type PanelScope = "c2c" | "group" | "channel" | "dm";
export type PanelTargetType = "all" | "specific";

export interface PanelItem {
  type: "command" | "link";
  name: string;
  desc?: string;
  only_admin?: boolean;
  link?: string;
}

export interface PanelConfig {
  items: PanelItem[];
  remark?: string;
  version?: number;
}

export interface PanelRecord {
  panel_id: string;
  scope: PanelScope;
  target_type: PanelTargetType;
  panel: PanelConfig;
  version?: number;
  created_at?: string;
  updated_at?: string;
}

export interface ListPanelsResponse {
  records?: PanelRecord[];
  next_cursor?: string;
  is_end?: boolean;
}

export interface CreatePanelRequest {
  scope: PanelScope;
  target_type: PanelTargetType;
  panel: PanelConfig;
  user_openids?: string[];
  group_openids?: string[];
}

export interface UpdatePanelRequest {
  panel: PanelConfig;
}
