import type { ModelCatalogEntry } from "../agents/model-catalog.js";
import type { CliDeps } from "../cli/deps.js";
import type { HealthSummary } from "../commands/health.js";
import type { ChatAbortControllerEntry } from "./chat-abort.js";
import type { ChatRunEntry } from "./server-chat.js";
import type { DedupeEntry } from "./server-shared.js";

export type NodeEventContext = {
  deps: CliDeps;
  broadcast: (event: string, payload: unknown, opts?: { dropIfSlow?: boolean }) => void;
  nodeSendToSession: (sessionKey: string, event: string, payload: unknown) => void;
  nodeSubscribe: (nodeId: string, sessionKey: string) => void;
  nodeUnsubscribe: (nodeId: string, sessionKey: string) => void;
  broadcastVoiceWakeChanged: (triggers: string[]) => void;
  addChatRun: (sessionId: string, entry: ChatRunEntry) => void;
  removeChatRun: (sessionId: string, clientRunId: string, sessionKey?: string) => ChatRunEntry | undefined;
  chatAbortControllers: Map<string, ChatAbortControllerEntry>;
  chatAbortedRuns: Map<string, number>;
  chatRunBuffers: Map<string, string>;
  chatDeltaSentAt: Map<string, number>;
  dedupe: Map<string, DedupeEntry>;
  agentRunSeq: Map<string, number>;
  getHealthCache: () => HealthSummary | null;
  refreshHealthSnapshot: (opts?: { probe?: boolean }) => Promise<HealthSummary>;
  loadGatewayModelCatalog: () => Promise<ModelCatalogEntry[]>;
  logGateway: { warn: (msg: string) => void };
  /** Rewrite a live node's declared capabilities; see NodeRegistry.updateCaps. */
  updateNodeCaps?: (nodeId: string, update: (caps: string[]) => string[]) => boolean;
  /** The platform a connected node declared (`ios`, `android`, `macos`…); see NodeRegistry.get. */
  nodePlatform?: (nodeId: string) => string | undefined;
};

export type NodeEvent = {
  event: string;
  payloadJSON?: string | null;
};

/**
 * What handling a node event came to, when the node is owed more than `ok`.
 * Only a process stream event can be refused today: an output for a stream
 * this gateway does not hold is answered with the contract's code in
 * `details.code`, and the companion ends that stream on hearing it.
 */
export type NodeEventOutcome = {
  refusal: { code: string; message: string };
};
