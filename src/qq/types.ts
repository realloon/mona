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

export const Intents = { GROUP_AND_C2C_EVENT: 1 << 25 } as const;

export interface GatewayPayload<T = unknown> {
  op: number;
  d?: T;
  s?: number | null;
  t?: string | null;
}

export interface HelloEventData { heartbeat_interval: number; }
export interface ReadyEventData { session_id: string; user: { id: string; username: string }; }

export interface C2CAttachment { content_type: string; filename?: string; url: string; }

export interface C2CMessageCreateEvent {
  id: string;
  author: { id?: string; user_openid?: string };
  content: string;
  timestamp: string;
  attachments?: C2CAttachment[];
}

export interface GatewayEventMap {
  READY: ReadyEventData;
  RESUMED: unknown;
  C2C_MESSAGE_CREATE: C2CMessageCreateEvent;
}

export interface C2CReplyRef { msg_id?: string; msg_seq?: number; event_id?: string; }
export interface SendC2CMessageRequest extends C2CReplyRef { content: string; }
export interface SendC2CMediaRequest extends C2CReplyRef { file_info: string; }
export interface SendC2CMessageResponse { id: string; timestamp: string; }

export type UploadC2CMediaRequest =
  | { file_type: 1 | 2 | 3 | 4; file_data: string; srv_send_msg: false; file_name?: string }
  | { file_type: 1 | 2 | 3 | 4; url: string; srv_send_msg: false };

export interface UploadC2CMediaResponse { file_uuid: string; file_info: string; ttl: number; }

export type PanelScope = "c2c" | "group" | "channel" | "dm";
export interface PanelItem { type: "command" | "link"; name: string; desc?: string; link?: string; }
export interface PanelConfig { items: PanelItem[]; remark?: string; version?: number; }
export interface PanelRecord { panel_id: string; scope: PanelScope; target_type: "all" | "specific"; panel: PanelConfig; version?: number; }
export interface CreatePanelRequest { scope: PanelScope; target_type: "all" | "specific"; panel: PanelConfig; }
export interface UpdatePanelRequest { panel: PanelConfig; }
