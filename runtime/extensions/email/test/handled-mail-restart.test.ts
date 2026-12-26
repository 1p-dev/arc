// A gateway restart and the duplicate check: mail that was delivered is not
// delivered again, and mail whose delivery failed is.

import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EmailChannelRuntime } from "../src/host-wiring.js";
import { DedupeCache, hashBody } from "../src/inbound/dedupe.js";
import { HandledMailStore } from "../src/inbound/handled-mail-store.js";
import { InMemoryAlertEmitter } from "../src/operator-alerts.js";
import { InMemoryThreadStore } from "../src/thread-store.js";
import type { EmailChannelConfig } from "../src/types.js";

let stateDir = "";

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "email-handled-mail-"));
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(stateDir, { recursive: true, force: true });
});

function sendOnlyConfig(): EmailChannelConfig {
  return {
    defaultAccount: "support",
    accounts: {
      support: {
        address: "support@example.com",
        displayName: "Support",
        auth: { mode: "oauth2", provider: "google-workspace", connectionRef: "test" },
        outbound: { replyToMode: "thread", from: "Support <support@example.com>" },
        quoteStrip: true,
        filters: {
          requireDmarc: "off",
          rejectAutoSubmitted: true,
          rejectListUnsubscribe: false,
          allowFrom: [],
          blockSubject: [],
          blockBody: [],
          attachment: { maxSizeMb: 25, blockExt: [] },
          rateLimit: {},
        },
        bounce: { surfaceToOperator: true, markTaskFailed: true, retainDays: 30 },
        preserveSubaddress: false,
      },
    },
  } as unknown as EmailChannelConfig;
}

const mail = (id: string, body: string) =>
  `From: alice@example.com\nTo: support@example.com\nMessage-ID: <${id}@h>\nSubject: Q\n\n${body}`;

/** One run of the gateway, from start to stop. */
async function run(dispatch: () => Promise<void>, during: (rt: EmailChannelRuntime) => Promise<void>) {
  const rt = new EmailChannelRuntime({
    channelConfig: sendOnlyConfig(),
    agentIdFor: () => "main",
    alerts: new InMemoryAlertEmitter(),
    dispatch,
    transportFor: () => ({ send: vi.fn(), probe: async () => {}, close: async () => {} }) as never,
    accessTokenFor: () => vi.fn() as never,
    threadStoreFor: () => new InMemoryThreadStore(),
    stateDir,
  });
  await rt.start();
  try {
    await during(rt);
  } finally {
    await rt.stop();
  }
}

const handledFile = () => {
  const name = readdirSync(stateDir).find((entry) => entry.startsWith("handled-mail-"));
  return name ? join(stateDir, name) : null;
};

describe("delivered mail across a gateway restart", () => {
  it("drops a mail delivered before the restart, and takes a new one with the same words", async () => {
    const dispatch = vi.fn(async () => {});
    await run(dispatch, async (rt) => {
      expect((await rt.ingestRaw("support", mail("one", "Yes"))).outcome).toBe("accept");
    });
    await run(dispatch, async (rt) => {
      expect(await rt.ingestRaw("support", mail("one", "Yes"))).toMatchObject({ outcome: "reject", stage: "dedupe" });
      expect((await rt.ingestRaw("support", mail("two", "Yes"))).outcome).toBe("accept");
    });
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it("delivers a mail whose delivery failed before the restart", async () => {
    await run(
      async () => {
        throw new Error("no agent");
      },
      async (rt) => {
        await expect(rt.ingestRaw("support", mail("one", "Yes"))).rejects.toThrow("no agent");
      },
    );
    const dispatch = vi.fn(async () => {});
    await run(dispatch, async (rt) => {
      expect((await rt.ingestRaw("support", mail("one", "Yes"))).outcome).toBe("accept");
    });
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("starts with a damaged file, says so without quoting it, and writes a good one", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await run(
      async () => {},
      async (rt) => void (await rt.ingestRaw("support", mail("one", "Yes"))),
    );
    const file = handledFile();
    expect(file).not.toBeNull();
    writeFileSync(file!, "<secret-id@h> is not JSON");

    await run(
      async () => {},
      async (rt) => {
        expect((await rt.ingestRaw("support", mail("two", "No"))).outcome).toBe("accept");
      },
    );
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("reason=SyntaxError");
    expect(String(warn.mock.calls[0]?.[0])).not.toContain("secret-id");
    expect(JSON.parse(readFileSync(file!, "utf-8")).messageIds).toHaveLength(1);
  });
});

describe("HandledMailStore", () => {
  it("joins changes that come together into one file, with no mail that was only seen", async () => {
    const cache = new DedupeCache(10);
    const filePath = join(stateDir, "handled.json");
    const store = new HandledMailStore({ filePath, cache, onError: vi.fn(), writeDelayMs: 5 });
    await store.load();
    for (const id of ["1@h", "2@h", "3@h"]) cache.record(id, hashBody(id));
    store.markHandled("1@h");
    store.markHandled("3@h");
    await vi.waitFor(() =>
      expect(JSON.parse(readFileSync(filePath, "utf-8"))).toEqual({ version: 1, messageIds: ["1@h", "3@h"] }),
    );
    await store.close();
  });

  it("reports a failed write and does not throw", async () => {
    const onError = vi.fn();
    writeFileSync(join(stateDir, "a-file"), "");
    const store = new HandledMailStore({
      filePath: join(stateDir, "a-file", "handled.json"),
      cache: new DedupeCache(10),
      onError,
    });
    store.markHandled("1@h");
    await store.close();
    expect(onError).toHaveBeenCalledTimes(1);
  });
});
