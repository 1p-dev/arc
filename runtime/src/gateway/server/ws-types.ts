import type { WebSocket } from "ws";
import type { AppConnectionMark } from "../../apps/app-credential.js";
import type { WsConnectionStats } from "../../infra/ws-metrics.js";
import type { LocalRuntimeGatewayCapabilityMetadata } from "../local-runtime-capability.js";
import type { PlatformCallerConnection } from "../platform-caller.js";
import type { PlatformTokenConnection } from "../platform-token-connection.js";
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
  /** This connection's counters (`gateway/ws-metrics.ts`); absent past the tracking cap. */
  wsStats?: WsConnectionStats;
  /** Server-issued context. Runtime clients cannot supply this through connect params. */
  internal?: {
    allowEphemeralSessionDelete?: boolean;
    allowAcpSessionCreate?: boolean;
    allowCronCreatedBy?: boolean;
    allowMessageOrigin?: boolean;
    localRuntimeCapability?: LocalRuntimeGatewayCapabilityMetadata;
    /** An Arc app's own connection (`apps/app-credential.ts`). */
    app?: AppConnectionMark;
    /** A device signed in to the platform, on an instance token (`gateway/platform-token.ts`). */
    platformToken?: PlatformTokenConnection;
    /** Software authenticated with an exchanged platform token (`gateway/platform-caller.ts`). */
    platformCaller?: PlatformCallerConnection;
    /** Direct loopback host-shell CLI operator connection with admin scope; never browser, proxy, app or remote. */
    localHostOperator?: boolean;
  };
};
