import { readFileSync } from "node:fs";
import net, { type AddressInfo, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  toBrokerAuthorizationResult,
  toBrokerControlHello,
  toBrokerRegistration,
  toBrokerRevokeRequest,
  VaultBrokerControlClient,
} from "./broker-control.js";
import type { VaultUseBinding, VaultUseSession } from "./types.js";
import { VaultUseSessionError } from "./use-sessions.js";

/**
 * ── The pin ───────────────────────────────────────────────────────────────────
 *
 * The player-one-vault broker is a Go process on the other side of a unix socket, and
 * it decodes every control frame with `json.NewDecoder(...).DisallowUnknownFields()`
 * (services/vault/internal/protocol/frame.go). A strict decoder makes every new
 * field a protocol change: a name the Go struct does not carry is not ignored,
 * the whole frame is refused and the control channel drops.
 *
 * On the 0.3.189 candidate F13 (cfb77ade7) added `lastUsedAt` and `revokedReason`
 * to the TypeScript `VaultUseBinding` and stamped `lastUsedAt` on every open and
 * authorization. `register` was serialising the internal binding whole, so the
 * second registration of any binding carried a field `contract.UseBinding` does
 * not name; the broker answered `registration_invalid` and every scheduled exec
 * holding a vault reference or a connectionRef failed. Nothing in either tree
 * noticed, because the TypeScript suites mock the broker and no build of the Go
 * side had changed.
 *
 * So this reads the Go source and asserts the frames the gateway sends carry only
 * names those structs declare. It is deliberately a subset test rather than an
 * equality one: an `omitempty` field the gateway has nothing to say about is
 * absent on the wire and that is correct.
 */

const GO_SOURCES = [
  "../../../services/vault/internal/contract/types.go",
  "../../../services/vault/internal/wire/messages.go",
] as const;

type GoStruct = Map<string, string>;

/**
 * Field name -> the Go type it holds, per struct, read out of the source. The
 * type is kept so the walk can follow a nested object to the struct that decodes
 * it without a hand-written table going stale beside the Go file.
 */
function readGoStructs(): Map<string, GoStruct> {
  const structs = new Map<string, GoStruct>();
  for (const relative of GO_SOURCES) {
    const path = fileURLToPath(new URL(relative, import.meta.url));
    const source = readFileSync(path, "utf8");
    let current: GoStruct | undefined;
    for (const line of source.split("\n")) {
      const opening = /^type\s+(\w+)\s+struct\s*\{/u.exec(line);
      if (opening?.[1]) {
        current = new Map();
        structs.set(opening[1], current);
        continue;
      }
      if (current && line.startsWith("}")) {
        current = undefined;
        continue;
      }
      if (!current) {
        continue;
      }
      const field = /^\s*[A-Z]\w*\s+([\w.*[\]]+)\s+`json:"([^",]+)/u.exec(line);
      if (field?.[1] && field[2]) {
        current.set(
          field[2],
          field[1]
            .replace(/^\[\]/u, "")
            .replace(/^\*/u, "")
            .replace(/^contract\./u, ""),
        );
      }
    }
  }
  return structs;
}

const GO_STRUCTS = readGoStructs();

/**
 * The control that this finder works. Without it a walk aimed one level off
 * returns a clean, convincing zero for every frame.
 */
function requireStruct(name: string): GoStruct {
  const fields = GO_STRUCTS.get(name);
  if (!fields || fields.size === 0) {
    throw new Error(`Go struct ${name} was not found in the vault contract source`);
  }
  return fields;
}

/** Every key the value carries that its Go struct does not name, at any depth. */
function unnamedKeys(value: unknown, structName: string, path = ""): string[] {
  const fields = requireStruct(structName);
  const found: string[] = [];
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const goType = fields.get(key);
    if (goType === undefined) {
      found.push(`${path}${key}`);
      continue;
    }
    if (!GO_STRUCTS.has(goType)) {
      continue;
    }
    for (const element of Array.isArray(child) ? child : [child]) {
      if (element && typeof element === "object") {
        found.push(...unnamedKeys(element, goType, `${path}${key}.`));
      }
    }
  }
  return found;
}

/** What actually reaches the socket: `encodeJsonFrame` sends `JSON.stringify`. */
function onTheWire(frame: unknown): unknown {
  return JSON.parse(JSON.stringify(frame));
}

const session: VaultUseSession = {
  id: "session-1",
  bindingId: "binding-1",
  itemId: "item-1",
  itemVersion: 2,
  policyEpoch: 3,
  bindingRevision: 4,
  principalId: "worker-a",
  runtimeIdentity: "uid:22001",
  agentId: "worker-a",
  projectId: "project-a",
  consumer: "exec",
  purpose: "run one approved command",
  createdAt: 1_757_000_000_000,
  lastUsedAt: 1_757_000_000_500,
  idleExpiresAt: 1_757_000_060_000,
  expiresAt: 1_757_000_300_000,
};

/**
 * A binding that has been used once, which after F13 is every binding on its
 * second registration. `lastUsedAt` and `revokedReason` are the two names the Go
 * struct does not carry.
 */
const usedBinding: VaultUseBinding = {
  id: "binding-1",
  itemId: "item-1",
  createdItemVersion: 1,
  policyEpoch: 3,
  revision: 4,
  projectId: "project-a",
  principalType: "agent",
  principalId: "worker-a",
  consumer: "exec",
  purpose: "run one approved command",
  policy: {
    protocol: "http",
    transport: "proxy",
    scheme: "https",
    host: "api.example.test",
    port: 443,
    methods: ["GET", "POST"],
    pathPrefixes: ["/v1/"],
    injection: { type: "bearer" },
    envAliases: ["EXAMPLE_API_KEY"],
    allowPrivateNetwork: false,
    allowSameOriginRedirects: false,
    maxRequestBytes: 1024,
    maxResponseBytes: 4096,
    responseMode: "full",
  },
  limits: { maxConcurrentRequests: 1 },
  idleTimeoutMs: 60_000,
  absoluteTimeoutMs: 300_000,
  createdAt: 1_756_999_000_000,
  expiresAt: 1_757_000_300_000,
  lastUsedAt: 1_757_000_000_500,
  revokedReason: "expired_idle",
};

describe("player-one-vault broker frame contract", () => {
  it("finds the structs it pins against", () => {
    expect([...requireStruct("BrokerSessionRegistration").keys()]).toEqual(["session", "binding", "runtimeUid"]);
    expect(requireStruct("UseBinding").has("lastUsedAt")).toBe(false);
    expect(requireStruct("UseBinding").has("revokedReason")).toBe(false);
    expect(requireStruct("UseSession").has("lastUsedAt")).toBe(true);
  });

  it("catches a field the Go struct does not name", () => {
    // The control. Every assertion below asserts an EMPTY list, which a walk
    // aimed one level off would also produce.
    expect(unnamedKeys({ scope: "session", id: "x", note: "no" }, "RevokeRequest")).toEqual(["note"]);
    expect(
      unnamedKeys(
        { session: {}, binding: { ...usedBinding, policy: { protocol: "command" } }, runtimeUid: 1 },
        "BrokerSessionRegistration",
      ),
    ).toEqual(["binding.lastUsedAt", "binding.revokedReason"]);
  });

  it("sends a registration frame the broker contract names, for a binding already used", () => {
    const frame = onTheWire(toBrokerRegistration(session, usedBinding, 22_001));
    expect(unnamedKeys(frame, "BrokerSessionRegistration")).toEqual([]);
    const binding = (frame as { binding: Record<string, unknown> }).binding;
    expect("lastUsedAt" in binding).toBe(false);
    expect("revokedReason" in binding).toBe(false);
    // The F13 behaviour is untouched: the fields still exist on the object the
    // rest of the runtime reads, they simply stop at the socket.
    expect(usedBinding.lastUsedAt).toBe(1_757_000_000_500);
    expect(usedBinding.revokedReason).toBe("expired_idle");
  });

  it("sends every other control frame within the contract", () => {
    expect(unnamedKeys(onTheWire(toBrokerControlHello()), "ControlHello")).toEqual([]);
    for (const scope of ["session", "binding", "item"] as const) {
      expect(unnamedKeys(onTheWire(toBrokerRevokeRequest(scope, "id-1")), "RevokeRequest")).toEqual([]);
    }
    const allowed = toBrokerAuthorizationResult({
      allowed: true,
      sessionId: session.id,
      itemVersion: session.itemVersion,
      policyEpoch: session.policyEpoch,
      bindingRevision: session.bindingRevision,
    });
    expect(unnamedKeys(onTheWire(allowed), "AuthorizationResult")).toEqual([]);
    expect("denialCode" in (onTheWire(allowed) as object)).toBe(false);
    const denied = toBrokerAuthorizationResult({
      allowed: false,
      sessionId: session.id,
      itemVersion: session.itemVersion,
      policyEpoch: session.policyEpoch,
      bindingRevision: session.bindingRevision,
      denialCode: "authorization_denied",
    });
    expect(unnamedKeys(onTheWire(denied), "AuthorizationResult")).toEqual([]);
  });

  it("keeps a command binding inside the contract", () => {
    const frame = onTheWire(toBrokerRegistration(session, { ...usedBinding, policy: { protocol: "command" } }, 22_001));
    expect(unnamedKeys(frame, "BrokerSessionRegistration")).toEqual([]);
  });

  /**
   * A gap the audit found rather than one this hotfix introduces, recorded so it
   * cannot be met again by surprise. Go carries one SSH authority in a separate
   * `ssh` field (`contract.SSHPolicy`: host, port, user, hostKeySha256,
   * maxDataBytes) and expects `policy` to hold nothing but the protocol; the
   * TypeScript policy is three lists inside `policy`. Registering an ssh-sign
   * binding has therefore always been refused, before F13 and after it. Whoever
   * implements the mapping rewrites this test rather than discovering the shape.
   */
  it("cannot yet represent an ssh-sign binding, and says so", () => {
    const frame = onTheWire(
      toBrokerRegistration(
        session,
        {
          ...usedBinding,
          policy: { protocol: "ssh-sign", hosts: ["git.example.test"], users: ["git"], hostKeyFingerprints: [] },
        },
        22_001,
      ),
    );
    expect(unnamedKeys(frame, "BrokerSessionRegistration")).toEqual([
      "binding.policy.hosts",
      "binding.policy.users",
      "binding.policy.hostKeyFingerprints",
    ]);
    expect(requireStruct("UseBinding").get("ssh")).toBe("SSHPolicy");
  });
});

/**
 * The wire proof. The pin above tests the builder; this drives the real client
 * over a real socket and reads the bytes, which is the only thing that would have
 * caught the live defect.
 */
describe("player-one-vault broker registration over the socket", () => {
  const closers: Array<() => void> = [];

  afterEach(() => {
    while (closers.length > 0) {
      closers.pop()?.();
    }
  });

  const MAGIC = Buffer.from("EVLT", "ascii");
  const HEADER_BYTES = 20;
  const KIND = {
    controlHello: 0x01,
    registerSession: 0x02,
    authorizeRequest: 0x04,
    authorizeResult: 0x05,
    capability: 0x20,
    ack: 0x3e,
    error: 0x3f,
  } as const;

  function encode(kind: number, streamId: bigint, value: unknown): Buffer {
    const payload = Buffer.from(JSON.stringify(value), "utf8");
    const result = Buffer.alloc(HEADER_BYTES + payload.byteLength);
    MAGIC.copy(result);
    result[4] = 1;
    result[5] = kind;
    result.writeBigUInt64BE(streamId, 8);
    result.writeUInt32BE(payload.byteLength, 16);
    payload.copy(result, HEADER_BYTES);
    return result;
  }

  function frameReader(onFrame: (kind: number, streamId: bigint, payload: Buffer) => void): (chunk: Buffer) => void {
    let buffered = Buffer.alloc(0);
    return (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.byteLength >= HEADER_BYTES) {
        const length = buffered.readUInt32BE(16);
        const total = HEADER_BYTES + length;
        if (buffered.byteLength < total) {
          return;
        }
        const kind = buffered[5] ?? 0;
        const streamId = buffered.readBigUInt64BE(8);
        const payload = Buffer.from(buffered.subarray(HEADER_BYTES, total));
        buffered = Buffer.from(buffered.subarray(total));
        onFrame(kind, streamId, payload);
      }
    };
  }

  async function connectedClient(options: {
    onRegister: (payload: unknown, reply: (frame: Buffer) => void, streamId: bigint) => void;
    onAuthorizeResult?: (payload: unknown, streamId: bigint) => void;
    onServerSocket?: (socket: Socket) => void;
    service?: unknown;
    logger?: { info?: (m: string) => void; warn?: (m: string) => void; error?: (m: string) => void };
  }): Promise<VaultBrokerControlClient> {
    let serverSocket: Socket | undefined;
    const server = net.createServer((socket) => {
      serverSocket = socket;
      options.onServerSocket?.(socket);
      socket.on("error", () => undefined);
      socket.on(
        "data",
        frameReader((kind, streamId, payload) => {
          if (kind === KIND.controlHello) {
            socket.write(encode(KIND.ack, streamId, { ok: true }));
            return;
          }
          if (kind === KIND.registerSession) {
            options.onRegister(JSON.parse(payload.toString("utf8")), (frame) => socket.write(frame), streamId);
            return;
          }
          if (kind === KIND.authorizeResult) {
            options.onAuthorizeResult?.(JSON.parse(payload.toString("utf8")), streamId);
          }
        }),
      );
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    closers.push(() => server.close());
    const port = (server.address() as AddressInfo).port;
    const client = new VaultBrokerControlClient({
      platform: "linux",
      service: (options.service ?? {}) as never,
      logger: options.logger,
      connect: () => net.createConnection({ host: "127.0.0.1", port }),
    });
    closers.push(() => {
      client.stop();
      serverSocket?.destroy();
    });
    await client.start();
    return client;
  }

  const opened = { capability: "vault-session:test-capability", session, binding: usedBinding }; // secret-scan-ok
  const context = {
    principalType: "agent" as const,
    principalId: "worker-a",
    agentId: "worker-a",
    projectId: "project-a",
    sessionKey: "agent:worker-a:test:vault",
    runtimeIdentity: "uid:22001",
    consumer: "exec",
    purpose: "run one approved command",
  };

  it("puts no internal binding field on the wire", async () => {
    let received: Record<string, unknown> | undefined;
    const client = await connectedClient({
      onRegister: (payload, reply, streamId) => {
        received = payload as Record<string, unknown>;
        reply(encode(KIND.ack, streamId, { ok: true }));
      },
    });
    await client.register(opened, context);
    expect(received).toBeDefined();
    expect(unnamedKeys(received, "BrokerSessionRegistration")).toEqual([]);
  });

  it("logs the frame kind and the broker's reason when a registration is refused", async () => {
    const error = vi.fn();
    const client = await connectedClient({
      logger: { error },
      onRegister: (_payload, reply, streamId) => {
        reply(
          encode(KIND.error, streamId, {
            code: "registration_invalid",
            message: "the vault use session registration is invalid",
          }),
        );
      },
    });
    await expect(client.register(opened, context)).rejects.toThrow("the vault use session registration is invalid");
    expect(error).toHaveBeenCalledWith(
      "[vault] player-one-vault broker refused the registerSession frame (registration_invalid: the vault use session registration is invalid)",
    );
  });

  it("reports session_expired on the wire when authorization fails from expiry, and authorization_denied otherwise", async () => {
    const encodeRaw = (kind: number, streamId: bigint, payload: Buffer): Buffer => {
      const result = Buffer.alloc(HEADER_BYTES + payload.byteLength);
      MAGIC.copy(result);
      result[4] = 1;
      result[5] = kind;
      result.writeBigUInt64BE(streamId, 8);
      result.writeUInt32BE(payload.byteLength, 16);
      payload.copy(result, HEADER_BYTES);
      return result;
    };

    const authorizeUseSession = vi
      .fn()
      .mockRejectedValueOnce(new VaultUseSessionError("session_expired", "Vault use session has expired"))
      .mockRejectedValueOnce(new VaultUseSessionError("session_released", "Vault use session is invalid or released"));

    let serverSocket: Socket | undefined;
    const results: Array<Record<string, unknown>> = [];
    let notifyResult: (() => void) | undefined;
    const nextResult = () =>
      new Promise<Record<string, unknown>>((resolve) => {
        notifyResult = () => resolve(results.at(-1)!);
      });

    const client = await connectedClient({
      service: { authorizeUseSession },
      onServerSocket: (socket) => {
        serverSocket = socket;
      },
      onRegister: (_payload, reply, streamId) => {
        reply(encode(KIND.ack, streamId, { ok: true }));
      },
      onAuthorizeResult: (payload) => {
        results.push(payload as Record<string, unknown>);
        notifyResult?.();
      },
    });
    await client.register(opened, context);

    const request = {
      sessionId: session.id,
      bindingId: session.bindingId,
      itemId: session.itemId,
      itemVersion: session.itemVersion,
      policyEpoch: session.policyEpoch,
      bindingRevision: session.bindingRevision,
      principalId: session.principalId,
      runtimeIdentity: session.runtimeIdentity,
      projectId: session.projectId,
      consumer: session.consumer,
      purpose: session.purpose,
    };

    const first = nextResult();
    serverSocket!.write(encode(KIND.authorizeRequest, 100n, request));
    serverSocket!.write(encodeRaw(KIND.capability, 100n, Buffer.from(opened.capability, "utf8")));
    expect(await first).toMatchObject({ allowed: false, denialCode: "session_expired" });

    const second = nextResult();
    serverSocket!.write(encode(KIND.authorizeRequest, 101n, request));
    serverSocket!.write(encodeRaw(KIND.capability, 101n, Buffer.from(opened.capability, "utf8")));
    expect(await second).toMatchObject({ allowed: false, denialCode: "authorization_denied" });
  });
});
