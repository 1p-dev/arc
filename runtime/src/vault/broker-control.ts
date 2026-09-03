import net, { type Socket } from "node:net";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { getVaultService } from "./runtime.js";
import { type VaultOpenedUseSession, VaultService } from "./service.js";
import { type VaultAuthorizationContext, type VaultUseBinding, type VaultUseSession } from "./types.js";

const MAGIC = Buffer.from("EVLT", "ascii");
const PROTOCOL_VERSION = 1;
const HEADER_BYTES = 20;
const MAX_METADATA_BYTES = 64 * 1024;
const MAX_CAPABILITY_BYTES = 1024;
const DEFAULT_CONTROL_SOCKET = "/run/easy-vault/control.sock";
const CONNECT_TIMEOUT_MS = 5_000;
const START_RETRY_DELAYS_MS = [100, 250, 500, 1_000] as const;

const KIND = {
  controlHello: 0x01,
  registerSession: 0x02,
  revokeSession: 0x03,
  authorizeRequest: 0x04,
  authorizeResult: 0x05,
  capability: 0x20,
  secret: 0x21,
  ack: 0x3e,
  error: 0x3f,
} as const;

type BrokerFrame = {
  kind: number;
  streamId: bigint;
  payload: Buffer;
};

type BrokerAck = { ok: boolean; affected?: number };
type BrokerError = { code?: string; message?: string };
type BrokerAuthorizationRequest = {
  sessionId: string;
  bindingId: string;
  itemId: string;
  itemVersion: number;
  policyEpoch: number;
  bindingRevision: number;
  principalId: string;
  runtimeIdentity: string;
  projectId?: string;
  consumer: string;
  purpose: string;
};

type BrokerRegistration = {
  session: VaultUseSession;
  binding: VaultUseBinding;
  runtimeUid: number;
};

type PendingReply = {
  resolve: (value: BrokerAck) => void;
  reject: (error: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
};

type RegisteredContext = {
  context: VaultAuthorizationContext;
  session: VaultUseSession;
  binding: VaultUseBinding;
};

type BrokerControlLogger = {
  info?: (message: string) => void;
  warn?: (message: string) => void;
  error?: (message: string) => void;
};

type VaultBrokerControlOptions = {
  socketPath?: string;
  platform?: NodeJS.Platform;
  connect?: (socketPath: string) => Socket;
  service?: VaultService;
  logger?: BrokerControlLogger;
  projectMaterial?: VaultBrokerMaterialProjector;
};

export type VaultBrokerMaterialProjectionInput = {
  material: Buffer; // secret-scan-ok
  binding: VaultUseBinding;
  session: VaultUseSession;
  context: VaultAuthorizationContext;
};

export type VaultBrokerMaterialProjector = (input: VaultBrokerMaterialProjectionInput) => Promise<Buffer>;

function parseJson<T>(payload: Buffer): T {
  return JSON.parse(payload.toString("utf8")) as T;
}

function encodeFrame(kind: number, streamId: bigint, payload: Uint8Array): Buffer {
  if (streamId <= 0n || payload.byteLength > 0xffff_ffff) {
    throw new Error("easy-vault frame is invalid");
  }
  const frame = Buffer.allocUnsafe(HEADER_BYTES + payload.byteLength);
  MAGIC.copy(frame, 0);
  frame[4] = PROTOCOL_VERSION;
  frame[5] = kind;
  frame.writeUInt16BE(0, 6);
  frame.writeBigUInt64BE(streamId, 8);
  frame.writeUInt32BE(payload.byteLength, 16);
  Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).copy(frame, HEADER_BYTES);
  return frame;
}

function encodeJsonFrame(kind: number, streamId: bigint, value: unknown): Buffer {
  const payload = Buffer.from(JSON.stringify(value), "utf8");
  if (payload.byteLength > MAX_METADATA_BYTES) {
    payload.fill(0);
    throw new Error("easy-vault metadata frame is too large");
  }
  try {
    return encodeFrame(kind, streamId, payload);
  } finally {
    payload.fill(0);
  }
}

function runtimeUid(runtimeIdentity: string): number {
  const match = /^uid:(\d+)$/u.exec(runtimeIdentity);
  const uid = match ? Number(match[1]) : Number.NaN;
  if (!Number.isSafeInteger(uid) || uid < 1 || uid > 0xffff_ffff) {
    throw new Error("Vault broker runtime identity is invalid");
  }
  return uid;
}

function sameOptional(left: string | undefined, right: string | undefined): boolean {
  return (left || undefined) === (right || undefined);
}

function authorizationMatches(request: BrokerAuthorizationRequest, registered: RegisteredContext): boolean {
  const { session, binding } = registered;
  return (
    request.sessionId === session.id &&
    request.bindingId === session.bindingId &&
    request.itemId === session.itemId &&
    request.itemVersion === session.itemVersion &&
    request.policyEpoch === session.policyEpoch &&
    request.bindingRevision === session.bindingRevision &&
    request.principalId === session.principalId &&
    request.runtimeIdentity === session.runtimeIdentity &&
    sameOptional(request.projectId, session.projectId) &&
    request.consumer === session.consumer &&
    request.purpose === session.purpose &&
    binding.id === session.bindingId &&
    binding.itemId === session.itemId
  );
}

export class VaultBrokerControlClient {
  readonly #socketPath: string;
  readonly #platform: NodeJS.Platform;
  readonly #connect: (socketPath: string) => Socket;
  readonly #logger?: BrokerControlLogger;
  readonly #projectMaterial?: VaultBrokerMaterialProjector;
  readonly #servicePromise: Promise<VaultService>;
  readonly #pending = new Map<bigint, PendingReply>();
  readonly #registered = new Map<string, RegisteredContext>();
  readonly #authorizationMetadata = new Map<bigint, BrokerAuthorizationRequest>();
  #socket: Socket | undefined;
  #connecting: Promise<void> | undefined;
  #readBuffer = Buffer.alloc(0);
  #nextStreamId = 1n;
  #writeQueue = Promise.resolve();
  #stopped = false;

  constructor(options: VaultBrokerControlOptions = {}) {
    this.#socketPath = options.socketPath ?? DEFAULT_CONTROL_SOCKET;
    this.#platform = options.platform ?? process.platform;
    this.#connect = options.connect ?? ((socketPath) => net.createConnection(socketPath));
    this.#servicePromise = options.service ? Promise.resolve(options.service) : getVaultService();
    // A vault service that cannot initialise (a keyring file with group/other
    // permission bits, a missing key) rejects this promise before anything
    // awaits it. Unobserved, that rejection killed the whole runtime at boot
    // (unhandledRejection -> process exit), seen live as a tenant crash loop
    // on 0.3.170. Observe it here; every real consumer still awaits the same
    // promise and receives the same error where it can fail closed.
    this.#servicePromise.catch(() => {});
    this.#logger = options.logger;
    this.#projectMaterial = options.projectMaterial;
  }

  async start(): Promise<void> {
    if (this.#platform !== "linux") {
      return;
    }
    // Surface a dead vault service at boot, once, through the caller's catch —
    // not at first use hours later. A permission error does not heal by
    // retrying, so it is checked before the connect/retry loop.
    await this.#servicePromise;
    for (let attempt = 0; ; attempt += 1) {
      try {
        await this.#ensureConnected();
        return;
      } catch (error) {
        const delay = START_RETRY_DELAYS_MS[attempt];
        if (delay === undefined) {
          throw error;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  async register(opened: VaultOpenedUseSession, context: VaultAuthorizationContext): Promise<void> {
    if (this.#platform !== "linux") {
      throw new Error("Vault broker use requires Linux runtime isolation");
    }
    const uid = runtimeUid(opened.session.runtimeIdentity);
    const registration: BrokerRegistration = {
      session: opened.session,
      binding: opened.binding,
      runtimeUid: uid,
    };
    const registered: RegisteredContext = {
      context: { ...context },
      session: { ...opened.session },
      binding: structuredClone(opened.binding),
    };
    this.#registered.set(opened.session.id, registered);
    try {
      await this.#requestWithOpaque(
        KIND.registerSession,
        registration,
        KIND.capability,
        Buffer.from(opened.capability, "utf8"),
      );
    } catch (error) {
      this.#registered.delete(opened.session.id);
      throw error;
    }
  }

  async revoke(scope: "session" | "binding" | "item", id: string): Promise<number> {
    const result = await this.#request(KIND.revokeSession, { scope, id });
    if (scope === "session") {
      this.#registered.delete(id);
    }
    if (scope === "binding") {
      for (const [sessionId, registered] of this.#registered) {
        if (registered.session.bindingId === id) {
          this.#registered.delete(sessionId);
        }
      }
    }
    if (scope === "item") {
      for (const [sessionId, registered] of this.#registered) {
        if (registered.session.itemId === id) {
          this.#registered.delete(sessionId);
        }
      }
    }
    return result.affected ?? 0;
  }

  stop(): void {
    this.#stopped = true;
    this.#socket?.destroy();
    this.#socket = undefined;
    this.#failPending(new Error("Vault broker control stopped"));
    this.#registered.clear();
    this.#authorizationMetadata.clear();
    this.#readBuffer.fill(0);
    this.#readBuffer = Buffer.alloc(0);
  }

  async #ensureConnected(): Promise<void> {
    if (this.#socket && !this.#socket.destroyed) {
      return;
    }
    if (this.#stopped) {
      throw new Error("Vault broker control is stopped");
    }
    const pending = this.#connecting ?? this.#connectOnce();
    this.#connecting = pending;
    try {
      await pending;
    } finally {
      if (this.#connecting === pending) {
        this.#connecting = undefined;
      }
    }
  }

  async #connectOnce(): Promise<void> {
    const socket = this.#connect(this.#socketPath);
    socket.setNoDelay?.(true);
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        socket.destroy();
        reject(new Error("Vault broker control connection timed out"));
      }, CONNECT_TIMEOUT_MS);
      timeout.unref?.();
      const connected = () => {
        clearTimeout(timeout);
        socket.off("error", failed);
        resolve();
      };
      const failed = (error: Error) => {
        clearTimeout(timeout);
        socket.off("connect", connected);
        reject(error);
      };
      socket.once("connect", connected);
      socket.once("error", failed);
    });
    if (this.#stopped) {
      socket.destroy();
      throw new Error("Vault broker control is stopped");
    }
    this.#socket = socket;
    socket.on("data", (chunk: Buffer) => this.#onData(chunk));
    socket.on("error", () => socket.destroy());
    socket.on("close", () => this.#onClose(socket));
    try {
      const hello = await this.#request(
        KIND.controlHello,
        {
          role: "gateway",
          protocolVersion: PROTOCOL_VERSION,
        },
        false,
      );
      if (!hello.ok) {
        throw new Error("Vault broker rejected the control connection");
      }
      this.#logger?.info?.("[vault] easy-vault broker control connected");
    } catch (error) {
      socket.destroy();
      throw error;
    }
  }

  async #request(kind: number, value: unknown, ensureConnected = true): Promise<BrokerAck> {
    if (ensureConnected) {
      await this.#ensureConnected();
    }
    const streamId = this.#nextStreamId++;
    const response = this.#createPendingReply(streamId);
    try {
      await this.#writeFrames([encodeJsonFrame(kind, streamId, value)]);
    } catch (error) {
      this.#rejectPending(streamId, error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
    return await response;
  }

  async #requestWithOpaque(kind: number, value: unknown, opaqueKind: number, opaque: Buffer): Promise<BrokerAck> {
    await this.#ensureConnected();
    const streamId = this.#nextStreamId++;
    const response = this.#createPendingReply(streamId);
    try {
      await this.#writeFrames([encodeJsonFrame(kind, streamId, value), encodeFrame(opaqueKind, streamId, opaque)]);
    } catch (error) {
      this.#rejectPending(streamId, error instanceof Error ? error : new Error(String(error)));
      throw error;
    } finally {
      opaque.fill(0);
    }
    return await response;
  }

  #onData(chunk: Buffer): void {
    if (chunk.byteLength === 0) {
      return;
    }
    this.#readBuffer = Buffer.concat([this.#readBuffer, chunk]);
    while (this.#readBuffer.byteLength >= HEADER_BYTES) {
      if (!this.#readBuffer.subarray(0, 4).equals(MAGIC)) {
        return this.#protocolFailure();
      }
      if (this.#readBuffer[4] !== PROTOCOL_VERSION || this.#readBuffer.readUInt16BE(6) !== 0) {
        return this.#protocolFailure();
      }
      const kind = this.#readBuffer[5] ?? 0;
      const streamId = this.#readBuffer.readBigUInt64BE(8);
      const length = this.#readBuffer.readUInt32BE(16);
      const maximum = kind === KIND.capability ? MAX_CAPABILITY_BYTES : MAX_METADATA_BYTES;
      if (streamId === 0n || length > maximum) {
        return this.#protocolFailure();
      }
      const total = HEADER_BYTES + length;
      if (this.#readBuffer.byteLength < total) {
        return;
      }
      const payload = Buffer.from(this.#readBuffer.subarray(HEADER_BYTES, total));
      const previous = this.#readBuffer;
      this.#readBuffer = Buffer.from(previous.subarray(total));
      previous.fill(0);
      const frame: BrokerFrame = { kind, streamId, payload };
      this.#dispatch(frame);
    }
  }

  #dispatch(frame: BrokerFrame): void {
    try {
      if (frame.kind === KIND.ack) {
        const ack = parseJson<BrokerAck>(frame.payload);
        if (ack.ok !== true) {
          throw new Error("Vault broker request was not acknowledged");
        }
        this.#resolvePending(frame.streamId, ack);
        return;
      }
      if (frame.kind === KIND.error) {
        const detail = parseJson<BrokerError>(frame.payload);
        this.#rejectPending(frame.streamId, new Error(detail.message || detail.code || "Vault broker request failed"));
        return;
      }
      if (frame.kind === KIND.authorizeRequest) {
        const request = parseJson<BrokerAuthorizationRequest>(frame.payload);
        this.#authorizationMetadata.set(frame.streamId, request);
        return;
      }
      if (frame.kind === KIND.capability) {
        const request = this.#authorizationMetadata.get(frame.streamId);
        this.#authorizationMetadata.delete(frame.streamId);
        if (!request) {
          throw new Error("Vault broker authorization capability is unpaired");
        }
        const capability = Buffer.from(frame.payload);
        void this.#authorize(frame.streamId, request, capability);
        return;
      }
      throw new Error("Vault broker control frame kind is invalid");
    } catch {
      this.#protocolFailure();
    } finally {
      frame.payload.fill(0);
    }
  }

  async #authorize(streamId: bigint, request: BrokerAuthorizationRequest, capability: Buffer): Promise<void> {
    let material: Buffer | undefined;
    try {
      const registered = this.#registered.get(request.sessionId);
      if (!registered || !authorizationMatches(request, registered)) {
        throw new Error("Vault broker authorization metadata is stale");
      }
      const service = await this.#servicePromise;
      const authorized = await service.authorizeUseSession(capability.toString("utf8"), registered.context);
      if (authorized.session.id !== request.sessionId) {
        throw new Error("Vault broker authorization session changed");
      }
      material = authorized.material;
      if (this.#projectMaterial) {
        const projected = await this.#projectMaterial({
          material,
          binding: authorized.binding,
          session: authorized.session,
          context: registered.context,
        });
        if (projected !== material) {
          material.fill(0);
          material = projected;
        }
      }
      if (material.byteLength === 0) {
        throw new Error("Vault broker authorization material is empty");
      }
      await this.#writeFrames([
        encodeJsonFrame(KIND.authorizeResult, streamId, {
          allowed: true,
          sessionId: authorized.session.id,
          itemVersion: authorized.session.itemVersion,
          policyEpoch: authorized.session.policyEpoch,
          bindingRevision: authorized.session.bindingRevision,
        }),
        encodeFrame(KIND.secret, streamId, material),
      ]);
    } catch {
      await this.#writeFrames([
        encodeJsonFrame(KIND.authorizeResult, streamId, {
          allowed: false,
          sessionId: request.sessionId,
          itemVersion: request.itemVersion,
          policyEpoch: request.policyEpoch,
          bindingRevision: request.bindingRevision,
          denialCode: "authorization_denied",
        }),
      ]).catch(() => undefined);
    } finally {
      capability.fill(0);
      material?.fill(0);
    }
  }

  #writeFrames(frames: Buffer[]): Promise<void> {
    const operation = this.#writeQueue.then(async () => {
      const socket = this.#socket;
      if (!socket || socket.destroyed) {
        throw new Error("Vault broker control is disconnected");
      }
      for (const frame of frames) {
        await new Promise<void>((resolve, reject) => {
          socket.write(frame, (error?: Error | null) => (error ? reject(error) : resolve()));
        });
      }
    });
    this.#writeQueue = operation.catch(() => undefined);
    return operation.finally(() => {
      for (const frame of frames) {
        frame.fill(0);
      }
    });
  }

  #createPendingReply(streamId: bigint): Promise<BrokerAck> {
    const response = new Promise<BrokerAck>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.#pending.delete(streamId);
        reject(new Error("Vault broker control request timed out"));
      }, CONNECT_TIMEOUT_MS);
      timeout.unref?.();
      this.#pending.set(streamId, { resolve, reject, timeout });
    });
    // A socket can close before the write path reaches its eventual await.
    // Mark the promise handled immediately while preserving its rejection for that await.
    void response.catch(() => undefined);
    return response;
  }

  #resolvePending(streamId: bigint, value: BrokerAck): void {
    const pending = this.#pending.get(streamId);
    if (!pending) {
      throw new Error("Vault broker response stream is unknown");
    }
    this.#pending.delete(streamId);
    clearTimeout(pending.timeout);
    pending.resolve(value);
  }

  #rejectPending(streamId: bigint, error: Error): void {
    const pending = this.#pending.get(streamId);
    if (!pending) {
      return;
    }
    this.#pending.delete(streamId);
    clearTimeout(pending.timeout);
    pending.reject(error);
  }

  #failPending(error: Error): void {
    for (const streamId of this.#pending.keys()) {
      this.#rejectPending(streamId, error);
    }
  }

  #protocolFailure(): void {
    this.#socket?.destroy();
  }

  #onClose(socket: Socket): void {
    if (this.#socket !== socket) {
      return;
    }
    this.#socket = undefined;
    this.#failPending(new Error("Vault broker control disconnected"));
    this.#authorizationMetadata.clear();
    const registered = [...this.#registered.values()];
    this.#registered.clear();
    void this.#servicePromise
      .then((service) => {
        for (const entry of registered) {
          try {
            service.releaseUseSession(entry.context, entry.session.id);
          } catch {
            // The broker has already revoked every session on control loss.
          }
        }
      })
      .catch(() => {
        // The service never initialised, so there are no use sessions to
        // release — and this chain must not become a second unhandled
        // rejection on top of the one the constructor already observed.
      });
    if (!this.#stopped) {
      this.#logger?.warn?.("[vault] easy-vault broker control disconnected");
    }
  }
}

/**
 * ONE control client per process, and this slot is why it is a global symbol
 * rather than a module `let`.
 *
 * It holds the single connection to the vault broker's unix control socket.
 * Runtime boot starts it (`src/gateway/easy-boot.ts` -> `startVaultBrokerControl`) while
 * five other plugin modules -- the artifact runner, the provider vault runtime,
 * `vault-exec-use` and the two vault tools -- reach it through the
 * `easy-flowdown-tools` seam with `getVaultBrokerControl()`. The plugin loader
 * compiles the seam in a graph of its own, so a module-scoped slot would split:
 * boot would start one client and every tool would get a SECOND that nothing
 * ever started -- no socket, no handshake, every vault use failing closed while
 * the boot log says the broker came up fine.
 *
 * A vault that is not running is as bad as none, which is why this is asserted
 * rather than assumed: `broker-control.plugin-graph-singleton.test.ts`.
 */
const CONTROL_CLIENT_KEY = Symbol.for("easy.vault.broker-control.client");

type ControlClientSlot = { client: VaultBrokerControlClient | undefined };

function clientSlot(): ControlClientSlot {
  return resolveGlobalSingleton<ControlClientSlot>(CONTROL_CLIENT_KEY, () => ({
    client: undefined,
  }));
}

export function getVaultBrokerControl(options: VaultBrokerControlOptions = {}): VaultBrokerControlClient {
  const slot = clientSlot();
  slot.client ??= new VaultBrokerControlClient(options);
  return slot.client;
}

export function startVaultBrokerControl(options: VaultBrokerControlOptions = {}): void {
  const client = getVaultBrokerControl(options);
  void client.start().catch((error: unknown) => {
    // An ERROR, not a warn: the runtime is up but every vault-backed feature
    // on this instance is dead until the named remedy is applied. It must not
    // read like routine noise.
    const message = `[vault] easy-vault broker unavailable; secure use will fail closed (${error instanceof Error ? error.message : String(error)})`;
    if (options.logger?.error) {
      options.logger.error(message);
    } else {
      options.logger?.warn?.(message);
    }
  });
}

export function resetVaultBrokerControlForTests(): void {
  const slot = clientSlot();
  slot.client?.stop();
  slot.client = undefined;
}
