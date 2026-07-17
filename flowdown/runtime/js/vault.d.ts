export interface FlowdownVaultBindingDescriptor {
  expiresAt: number;
}

export interface FlowdownVaultRequest {
  method?: string;
  url: string;
  headers?: Record<string, string> | Array<[string, string]>;
  body?: string | Uint8Array | Record<string, unknown> | unknown[];
  timeoutMs?: number;
}

export interface FlowdownVaultResponse {
  statusCode: number;
  headers?: Array<{ name: string; value: string }>;
  body?: Uint8Array;
  text?: string;
}

export declare class FlowdownVaultClient {
  constructor(options?: {
    bindings?: Record<string, FlowdownVaultBindingDescriptor>;
    call?: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  });
  static fromEnv(options?: Record<string, unknown>): FlowdownVaultClient;
  list(): Array<{ name: string; expiresAt: number }>;
  request(name: string, request: FlowdownVaultRequest): Promise<FlowdownVaultResponse>;
  use(name: string, request: FlowdownVaultRequest): Promise<FlowdownVaultResponse>;
  release(name: string): Promise<{ ok: boolean; released?: boolean }>;
}
