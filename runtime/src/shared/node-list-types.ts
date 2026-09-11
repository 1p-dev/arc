export type NodeListNode = {
  nodeId: string;
  displayName?: string;
  platform?: string;
  version?: string;
  coreVersion?: string;
  uiVersion?: string;
  remoteIp?: string;
  deviceFamily?: string;
  modelIdentifier?: string;
  /**
   * The machine in one phrase: `MacBook Air (Mac15,12), Apple M3, 16 GB`.
   * The live session's claim where there is one, else what the pairing stored,
   * so an offline computer still says what it is.
   */
  hardware?: string;
  pathEnv?: string;
  caps?: string[];
  commands?: string[];
  permissions?: Record<string, boolean>;
  paired?: boolean;
  connected?: boolean;
  connectedAtMs?: number;
  /**
   * When this computer's connection last ended, when this gateway watched it
   * happen (`gateway/node-last-disconnect.ts`). Absent on a connected row, and
   * on an offline one this gateway has not seen drop since it started.
   */
  disconnectedAtMs?: number;
  /**
   * The most recent moment anything recorded this computer. Weaker than
   * `disconnectedAtMs`: the pairing stamps behind it are written when a
   * computer ARRIVES, so it is a floor and never a disconnect time.
   */
  lastSeenMs?: number;
};

export type PendingRequest = {
  requestId: string;
  nodeId: string;
  displayName?: string;
  platform?: string;
  version?: string;
  coreVersion?: string;
  uiVersion?: string;
  remoteIp?: string;
  isRepair?: boolean;
  ts: number;
};

export type PairedNode = {
  nodeId: string;
  token?: string;
  displayName?: string;
  platform?: string;
  version?: string;
  coreVersion?: string;
  uiVersion?: string;
  remoteIp?: string;
  permissions?: Record<string, boolean>;
  createdAtMs?: number;
  approvedAtMs?: number;
  lastConnectedAtMs?: number;
};

export type PairingList = {
  pending: PendingRequest[];
  paired: PairedNode[];
};
