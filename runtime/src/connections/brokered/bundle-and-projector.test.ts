import { describe, expect, it, vi } from "vitest";
import type { ConnectionClientRegistration } from "../../plugins/types.js";
import { ConnectionFailure } from "../failures.js";
import {
  brokeredBundleProvider,
  isBrokeredConnectionBundle,
  parseBrokeredConnectionBundle,
  serializeBrokeredConnectionBundle,
} from "./bundle.js";
import { generatePkcePair, isValidBrokeredHandle, isValidBrokeredIntentId } from "./pkce.js";
import { BrokeredAccessTokenProjector } from "./projector.js";

function makeFakeClient(overrides: Partial<ConnectionClientRegistration> = {}): ConnectionClientRegistration {
  return {
    id: "managed-oauth",
    adapters: ["google-workspace", "microsoft-365", "onedrive", "dropbox"],
    capabilities: {
      "google-workspace": ["email.send", "calendar", "drive.picked"],
      "microsoft-365": ["email.send"],
      onedrive: ["storage"],
      dropbox: ["storage"],
    },
    mayOffer: () => ({ offer: true }),
    start: async () => ({ authorizationUrl: "https://provider.example/auth", expiresAt: Date.now() + 600_000 }),
    collect: async () => ({
      connection: "v1.meta.iv.ct-initial",
      accessToken: "at-initial", // secret-scan-ok: test fixture
      expiresAt: Date.now() + 3_600_000,
      scopes: ["https://www.googleapis.com/auth/gmail.send"],
      capabilities: ["email.send"],
      account: { email: "alice@example.test", id: "sub-1" }, // pii-ok: test fixture
    }),
    accessToken: async () => ({
      accessToken: "at-refreshed", // secret-scan-ok: test fixture
      expiresAt: Date.now() + 3_600_000,
    }),
    revoke: async () => {},
    ...overrides,
  };
}

describe("brokered bundle serialization and parsing", () => {
  it("round-trips a valid brokered bundle and discriminates it from own-app bundles", () => {
    const raw = serializeBrokeredConnectionBundle({
      provider: "google-workspace",
      clientId: "managed-oauth",
      connection: "v1.abc.def.ghi",
      scopes: ["https://www.googleapis.com/auth/calendar.events", "https://www.googleapis.com/auth/gmail.send"],
      capabilities: ["calendar", "email.send"],
      accountEmail: "alice@example.test", // pii-ok: test fixture
      accountId: "google-sub-123",
    });

    expect(isBrokeredConnectionBundle(raw)).toBe(true);
    expect(brokeredBundleProvider(raw)).toBe("google-workspace");
    expect(parseBrokeredConnectionBundle(raw, "google-workspace")).toEqual({
      version: 1,
      kind: "brokered",
      provider: "google-workspace",
      clientId: "managed-oauth",
      connection: "v1.abc.def.ghi",
      scopes: ["https://www.googleapis.com/auth/calendar.events", "https://www.googleapis.com/auth/gmail.send"],
      capabilities: ["calendar", "email.send"],
      accountEmail: "alice@example.test", // pii-ok: test fixture
      accountId: "google-sub-123",
    });

    const ownApp = Buffer.from(
      JSON.stringify({
        version: 1,
        provider: "google-workspace",
        clientId: "cid",
        clientSecret: "csec", // secret-scan-ok: test fixture
        refreshToken: "rtok", // secret-scan-ok: test fixture
        scopes: ["openid"],
      }),
    );
    expect(isBrokeredConnectionBundle(ownApp)).toBe(false);
    expect(brokeredBundleProvider(ownApp)).toBeUndefined();
  });

  it("rejects mismatched provider, extra keys, or malformed blobs", () => {
    const raw = serializeBrokeredConnectionBundle({
      provider: "dropbox",
      clientId: "managed-oauth",
      connection: "v1.meta.iv.ct",
      scopes: ["files.content.read"],
      capabilities: ["storage"],
    });
    expect(() => parseBrokeredConnectionBundle(raw, "onedrive")).toThrow(/invalid/i);

    const extraKey = Buffer.from(JSON.stringify({ ...JSON.parse(raw.toString("utf8")), unexpected: true }));
    expect(() => parseBrokeredConnectionBundle(extraKey, "dropbox")).toThrow(/invalid/i);

    expect(() =>
      serializeBrokeredConnectionBundle({
        provider: "dropbox",
        clientId: "managed-oauth",
        connection: "line1\nline2",
        scopes: [],
        capabilities: ["storage"],
      }),
    ).toThrow(/incomplete/i);
  });
});

describe("PKCE helpers", () => {
  it("produces 43-char base64url S256 verifier and challenge", () => {
    const pair = generatePkcePair();
    expect(pair.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(pair.challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(pair.challenge).not.toBe(pair.verifier);
    expect(isValidBrokeredIntentId("a".repeat(32))).toBe(true);
    expect(isValidBrokeredIntentId("short")).toBe(false);
    expect(isValidBrokeredHandle("h".repeat(32))).toBe(true);
    expect(isValidBrokeredHandle("bad handle with spaces")).toBe(false);
  });
});

describe("BrokeredAccessTokenProjector", () => {
  it("serializes concurrent refreshes per item, caches tokens, and writes back rotated blobs", async () => {
    let now = 1_000_000;
    let stored = serializeBrokeredConnectionBundle({
      provider: "onedrive",
      clientId: "managed-oauth",
      connection: "v1.sealed-blob-original-SECRET",
      scopes: ["Files.ReadWrite"],
      capabilities: ["storage"],
      accountEmail: "bob@example.test", // pii-ok: test fixture
    });

    let calls = 0;
    const client = makeFakeClient({
      accessToken: async ({ connection }) => {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 15));
        expect(connection).toBe("v1.sealed-blob-original-SECRET");
        return {
          accessToken: "fresh-access-token-SECRET-1", // secret-scan-ok: test fixture
          expiresAt: now + 3_600_000,
          connection: "v1.sealed-blob-rotated-SECRET",
        };
      },
    });

    const writeBacks: Buffer[] = [];
    const logs: string[] = [];
    const projector = new BrokeredAccessTokenProjector({
      clients: [client],
      now: () => now,
      logger: { warn: (msg) => logs.push(msg) },
      writeBack: async ({ material }) => {
        const copy = Buffer.from(material);
        writeBacks.push(copy);
        stored = copy;
      },
    });

    const [first, second] = await Promise.all([
      projector.project({ itemId: "item-1", expectedProvider: "onedrive", load: async () => Buffer.from(stored) }),
      projector.project({ itemId: "item-1", expectedProvider: "onedrive", load: async () => Buffer.from(stored) }),
    ]);

    expect(calls).toBe(1);
    expect(first.accessToken).toBe("fresh-access-token-SECRET-1");
    expect(second.accessToken).toBe("fresh-access-token-SECRET-1");
    expect(writeBacks).toHaveLength(1);
    expect(parseBrokeredConnectionBundle(stored, "onedrive").connection).toBe("v1.sealed-blob-rotated-SECRET");
    expect(logs.join("\n")).not.toContain("SECRET");
  });

  it("retries failed write-back of a rotated blob on the next projection turn", async () => {
    let now = 2_000_000;
    let stored = serializeBrokeredConnectionBundle({
      provider: "dropbox",
      clientId: "managed-oauth",
      connection: "v1.blob-1-SECRET",
      scopes: ["files.content.read"],
      capabilities: ["storage"],
    });
    let writeAttempts = 0;
    const seenBlobs: string[] = [];
    const logs: string[] = [];

    const client = makeFakeClient({
      accessToken: async ({ connection }) => {
        seenBlobs.push(connection);
        return {
          accessToken: `tok-${seenBlobs.length}-SECRET`, // secret-scan-ok: test fixture
          expiresAt: now + 120_000,
          connection: seenBlobs.length === 1 ? "v1.blob-2-SECRET" : undefined,
        };
      },
    });

    const projector = new BrokeredAccessTokenProjector({
      clients: [client],
      now: () => now,
      logger: { warn: (msg) => logs.push(msg) },
      writeBack: async ({ material }) => {
        writeAttempts += 1;
        if (writeAttempts === 1) {
          throw new Error("vault temporarily locked");
        }
        stored = Buffer.from(material);
      },
    });

    await projector.project({ itemId: "item-2", expectedProvider: "dropbox", load: async () => Buffer.from(stored) });
    expect(writeAttempts).toBe(1);
    expect(parseBrokeredConnectionBundle(stored, "dropbox").connection).toBe("v1.blob-1-SECRET");

    now += 100_000;
    await projector.project({ itemId: "item-2", expectedProvider: "dropbox", load: async () => Buffer.from(stored) });
    expect(writeAttempts).toBe(2);
    expect(parseBrokeredConnectionBundle(stored, "dropbox").connection).toBe("v1.blob-2-SECRET");
    expect(seenBlobs).toEqual(["v1.blob-1-SECRET", "v1.blob-2-SECRET"]);
    expect(logs.join("\n")).not.toContain("SECRET");
  });

  it("maps reconnect errors to ConnectionFailure(needs_reconnect) without leaking blobs or tokens", async () => {
    const stored = serializeBrokeredConnectionBundle({
      provider: "google-workspace",
      clientId: "managed-oauth",
      connection: "v1.secret-blob-DO-NOT-LOG",
      scopes: ["https://www.googleapis.com/auth/gmail.send"],
      capabilities: ["email.send"],
    });

    for (const code of ["reconnect_required", "invalid_connection", "wrong_instance"] as const) {
      const logs: string[] = [];
      const client = makeFakeClient({
        accessToken: vi.fn(async () => {
          throw Object.assign(new Error("raw error containing v1.secret-blob-DO-NOT-LOG and access-token-SECRET"), {
            code,
          });
        }),
      });
      const projector = new BrokeredAccessTokenProjector({
        clients: [client],
        logger: { warn: (msg) => logs.push(msg) },
        writeBack: async () => {},
      });

      let caught: unknown;
      try {
        await projector.project({
          itemId: "item-3",
          expectedProvider: "google-workspace",
          load: async () => Buffer.from(stored),
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ConnectionFailure);
      expect((caught as ConnectionFailure).code).toBe("needs_reconnect");
      expect((caught as Error).message).not.toContain("DO-NOT-LOG");
      expect((caught as Error).message).not.toContain("SECRET");
      expect(logs.join("\n")).not.toContain("DO-NOT-LOG");
      expect(logs.join("\n")).not.toContain("SECRET");
    }
  });
});
