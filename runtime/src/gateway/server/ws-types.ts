import type { WebSocket } from "ws";
import type { LocalRuntimeGatewayCapabilityMetadata } from "../local-runtime-capability.js";
import type { ConnectParams } from "../protocol/index.js";

export type GatewayWsClient = {
  socket: WebSocket;
  connect: ConnectParams;
  connId: string;
  presenceKey?: string;
  clientIp?: string;
  canvasHostUrl?: string;
  canvasCapability?: string;
  canvasCapabilityExpiresAtMs?: number;
  /** Server-issued context. Runtime clients cannot supply this through connect params. */
  internal?: {
    allowEphemeralSessionDelete?: boolean;
    allowAcpSessionCreate?: boolean;
    allowCronCreatedBy?: boolean;
    allowMessageOrigin?: boolean;
    localRuntimeCapability?: LocalRuntimeGatewayCapabilityMetadata;
  };
};
