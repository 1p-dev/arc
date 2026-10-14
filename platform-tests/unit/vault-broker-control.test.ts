import net, { type AddressInfo, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VaultBrokerControlClient } from "../../runtime/src/vault/broker-control.js";

const MAGIC = Buffer.from("EVLT", "ascii");
const HEADER_BYTES = 20;
const KIND = {
  controlHello: 0x01,
  registerSession: 0x02,
  authorizeRequest: 0x04,
  authorizeResult: 0x05,
  capability: 0x20,
  secret: 0x21,
  ack: 0x3e,
} as const;

type Frame = { kind: number; streamId: bigint; payload: Buffer };

function encode(kind: number, streamId: bigint, value: unknown, opaque = false): Buffer {
  const payload = opaque
    ? Buffer.from(value as Uint8Array)
    : Buffer.from(JSON.stringify(value), "utf8");
  const result = Buffer.alloc(HEADER_BYTES + payload.byteLength);
  MAGIC.copy(result);
  result[4] = 1;
  result[5] = kind;
  result.writeBigUInt64BE(streamId, 8);
  result.writeUInt32BE(payload.byteLength, 16);
  payload.copy(result, HEADER_BYTES);
  payload.fill(0);
  return result;
}

function frameReader(onFrame: (frame: Frame) => void): (chunk: Buffer) => void {
  let buffered = Buffer.alloc(0);
  return (chunk) => {
    buffered = Buffer.concat([buffered, chunk]);
    while (buffered.byteLength >= HEADER_BYTES) {
      const length = buffered.readUInt32BE(16);
      const total = HEADER_BYTES + length;
      if (buffered.byteLength < total) return;
      const frame: Frame = {
        kind: buffered[5] ?? 0,
        streamId: buffered.readBigUInt64BE(8),
        payload: Buffer.from(buffered.subarray(HEADER_BYTES, total)),
      };
      buffered = Buffer.from(buffered.subarray(total));
      onFrame(frame);
    }
  };
}

describe("player-one-vault gateway control client", () => {
  const closers: Array<() => void> = [];

  afterEach(() => {
    while (closers.length > 0) closers.pop()?.();
  });

  it("registers a UID-bound session and answers live authorisation without logging material", async () => {
    const material = "broker-only-secret"; // secret-scan-ok
    const projectedMaterial = "projected-broker-secret"; // secret-scan-ok
    const opened = {
      capability: "vault-session:test-capability", // secret-scan-ok
      session: {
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
        consumer: "flow:test",
        purpose: "send one approved request",
        createdAt: Date.now(),
        lastUsedAt: Date.now(),
        idleExpiresAt: Date.now() + 60_000,
        expiresAt: Date.now() + 300_000,
      },
      binding: {
        id: "binding-1",
        itemId: "item-1",
        createdItemVersion: 1,
        policyEpoch: 3,
        revision: 4,
        projectId: "project-a",
        principalType: "agent" as const,
        principalId: "worker-a",
        consumer: "flow:test",
        purpose: "send one approved request",
        policy: {
          protocol: "http" as const,
          transport: "structured" as const,
          scheme: "https" as const,
          host: "api.example.test",
          port: 443,
          methods: ["POST"],
          pathPrefixes: ["/v1/"],
          injection: { type: "bearer" as const },
          envAliases: ["EXAMPLE_API_KEY"],
          allowPrivateNetwork: false,
          allowSameOriginRedirects: false,
          maxRequestBytes: 1024,
          maxResponseBytes: 4096,
          responseMode: "full" as const,
        },
        limits: { maxConcurrentRequests: 1 },
        idleTimeoutMs: 60_000,
        absoluteTimeoutMs: 300_000,
        createdAt: Date.now(),
      },
    };
    const authorizeUseSession = vi.fn(async () => ({
      binding: opened.binding,
      session: opened.session,
      material: Buffer.from(material),
    }));
    const releaseUseSession = vi.fn(() => true);
    const service = { authorizeUseSession, releaseUseSession } as any;
    const projectMaterial = vi.fn(async ({ material: raw }: { material: Buffer }) => {
      expect(raw.toString("utf8")).toBe(material);
      return Buffer.from(projectedMaterial);
    });
    const context = {
      principalType: "agent" as const,
      principalId: "worker-a",
      agentId: "worker-a",
      projectId: "project-a",
      sessionKey: "agent:worker-a:test:vault",
      runtimeIdentity: "uid:22001",
      consumer: "flow:test",
      purpose: "send one approved request",
    };

    let serverSocket: Socket | undefined;
    let registeredCapability = "";
    let registrationStream = 0n;
    let resolveSecret!: (value: string) => void;
    let rejectSecret!: (error: unknown) => void;
    const receivedSecret = new Promise<string>((resolve, reject) => {
      resolveSecret = resolve;
      rejectSecret = reject;
    });
    const server = net.createServer((socket) => {
      serverSocket = socket;
      socket.on("error", rejectSecret);
      socket.on(
        "data",
        frameReader((frame) => {
          try {
            if (frame.kind === KIND.controlHello) {
              socket.write(encode(KIND.ack, frame.streamId, { ok: true }));
            } else if (frame.kind === KIND.registerSession) {
              const registration = JSON.parse(frame.payload.toString("utf8"));
              expect(registration.runtimeUid).toBe(22001);
              expect(registration.session.id).toBe("session-1");
              registrationStream = frame.streamId;
            } else if (frame.kind === KIND.capability && frame.streamId === registrationStream) {
              registeredCapability = frame.payload.toString("utf8");
              socket.write(encode(KIND.ack, frame.streamId, { ok: true }));
              const authorizationStream = (1n << 63n) | 7n;
              socket.write(
                encode(KIND.authorizeRequest, authorizationStream, {
                  sessionId: opened.session.id,
                  bindingId: opened.session.bindingId,
                  itemId: opened.session.itemId,
                  itemVersion: opened.session.itemVersion,
                  policyEpoch: opened.session.policyEpoch,
                  bindingRevision: opened.session.bindingRevision,
                  principalId: opened.session.principalId,
                  runtimeIdentity: opened.session.runtimeIdentity,
                  projectId: opened.session.projectId,
                  consumer: opened.session.consumer,
                  purpose: opened.session.purpose,
                }),
              );
              socket.write(
                encode(
                  KIND.capability,
                  authorizationStream,
                  Buffer.from(registeredCapability),
                  true,
                ),
              );
            } else if (frame.kind === KIND.authorizeResult) {
              expect(JSON.parse(frame.payload.toString("utf8"))).toMatchObject({
                allowed: true,
                sessionId: "session-1",
              });
            } else if (frame.kind === KIND.secret) {
              resolveSecret(frame.payload.toString("utf8"));
            }
          } catch (error) {
            rejectSecret(error);
          } finally {
            frame.payload.fill(0);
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
      service,
      projectMaterial,
      connect: () => net.createConnection({ host: "127.0.0.1", port }),
    });
    closers.push(() => {
      client.stop();
      serverSocket?.destroy();
    });

    await client.start();
    await client.register(opened, context);
    await expect(receivedSecret).resolves.toBe(projectedMaterial);
    expect(registeredCapability).toBe(opened.capability);
    expect(authorizeUseSession).toHaveBeenCalledWith(opened.capability, context);
    expect(projectMaterial).toHaveBeenCalledWith(
      expect.objectContaining({
        binding: opened.binding,
        session: opened.session,
      }),
    );
  });

  it("retries the boot handshake when a retiring gateway still owns the control connection", async () => {
    let connectionCount = 0;
    const sockets = new Set<Socket>();
    const server = net.createServer((socket) => {
      connectionCount += 1;
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => undefined);
      socket.on(
        "data",
        frameReader((frame) => {
          try {
            if (connectionCount === 1) {
              socket.destroy();
              return;
            }
            if (frame.kind === KIND.controlHello) {
              socket.write(encode(KIND.ack, frame.streamId, { ok: true }));
            }
          } finally {
            frame.payload.fill(0);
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
    closers.push(() => {
      for (const socket of sockets) socket.destroy();
      server.close();
    });
    const port = (server.address() as AddressInfo).port;
    const client = new VaultBrokerControlClient({
      platform: "linux",
      service: {} as any,
      connect: () => net.createConnection({ host: "127.0.0.1", port }),
    });
    closers.push(() => client.stop());

    await client.start();

    expect(connectionCount).toBe(2);
  });
});
