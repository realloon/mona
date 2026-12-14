export interface AiApiErrorOptions {
  message: string;
  provider: string;
  status: number;
  code?: string;
  type?: string;
  requestId?: string;
  body: string;
}

export class AiApiError extends Error {
  readonly provider: string;
  readonly status: number;
  readonly code?: string;
  readonly type?: string;
  readonly requestId?: string;
  readonly body: string;

  constructor(options: AiApiErrorOptions) {
    super(options.message);
    this.name = "AiApiError";
    this.provider = options.provider;
    this.status = options.status;
    this.code = options.code;
    this.type = options.type;
    this.requestId = options.requestId;
    this.body = options.body;
  }
}
