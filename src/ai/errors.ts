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

  constructor(opts: AiApiErrorOptions) {
    super(opts.message);
    this.name = "AiApiError";
    Object.assign(this, opts);
    this.provider = opts.provider;
    this.status = opts.status;
    this.body = opts.body;
  }
}
