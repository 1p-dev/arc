import { afterEach, describe, expect, it } from "vitest";
import {
  ensureRemoteHarnessKeyFiles,
  hasHarnessKeyFileSink,
  resetHarnessKeyFileSinksForTests,
} from "../../vault/harness-key-files-remote.js";
import type { HarnessKeyRef } from "../../vault/harness-key-refs.js";
import { registerRemoteKeyFileSink } from "./remote-key-files.js";
import type { AcpChannelKeyFiles } from "./transport.js";

afterEach(() => {
  resetHarnessKeyFileSinksForTests();
});

/** A stream's key verbs, refusing a name the stream would (Sidekick's `valid_key_name`): one folder for its sessions. */
function stream() {
  const files = new Map<string, string>();
  const keyFiles: AcpChannelKeyFiles = {
    putKey: async (name, data) => {
      if (!/^[a-z0-9._-]{1,64}$/u.test(name)) {
        throw new Error(`refused key name ${name}`);
      }
      files.set(name, Buffer.from(data).toString("utf8"));
      return `/home/sam/.sidekick/keys/f1/${name}`;
    },
    removeKey: async (name) => files.delete(name),
  };
  return { files, keyFiles };
}

const KEY: HarnessKeyRef = { itemId: "item-1", env: "P1_KEY_FILE_GH", label: "GitHub" };

/** The Vault's own write, as a turn's key files are written (lane D), with a service that grants the key. */
async function vaultWrites(sessionKey: string) {
  const service = {
    harnessHoldsUse: async () => true,
    resolveForRemoteHarnessKeyFile: async () => Buffer.from(`material-of-${sessionKey}`),
  };
  return await ensureRemoteHarnessKeyFiles({
    sessionKey,
    keys: [KEY],
    context: {} as never,
    service: service as never,
  });
}

describe("a harness session's key files on its paired computer", () => {
  it("is registered with the Vault before anything opens, and opens the session for the first key", async () => {
    const { files, keyFiles } = stream();
    let opened = 0;
    const sink = registerRemoteKeyFileSink({
      sessionKey: "agent:robin:acp:1",
      recipient: "robin",
      tag: "a".repeat(24),
      open: async () => {
        opened += 1;
        sink.use(keyFiles);
        return keyFiles;
      },
    });
    expect(hasHarnessKeyFileSink("agent:robin:acp:1")).toBe(true);
    expect(opened).toBe(0);
    const written = await vaultWrites("agent:robin:acp:1");
    expect(opened).toBe(1);
    expect(written.environment.P1_KEY_FILE_GH).toMatch(/^\/home\/sam\/\.sidekick\/keys\/f1\/[a-z0-9._-]+$/u);
    expect(sink.environment()).toEqual(written.environment);
    sink.release();
    expect(hasHarnessKeyFileSink("agent:robin:acp:1")).toBe(false);
    expect([...files.values()]).toEqual(["material-of-agent:robin:acp:1"]);
  });

  it("gives each session's key a lowercase name of its own in a stream two sessions share", async () => {
    const { files, keyFiles } = stream();
    const open = async () => keyFiles;
    for (const [sessionKey, tag] of [
      ["agent:a:acp:1", "a".repeat(24)],
      ["agent:b:acp:1", "b".repeat(24)],
    ] as const) {
      registerRemoteKeyFileSink({ sessionKey, recipient: "x", tag, open }).use(keyFiles);
    }
    const [a, b] = [await vaultWrites("agent:a:acp:1"), await vaultWrites("agent:b:acp:1")];
    expect(a.environment.P1_KEY_FILE_GH).not.toBe(b.environment.P1_KEY_FILE_GH);
    expect(files.size).toBe(2);
    expect([...files.values()].toSorted()).toEqual(["material-of-agent:a:acp:1", "material-of-agent:b:acp:1"]);
  });

  it("starts afresh on a new stream, which holds none of the old one's files, so the Vault writes them again", async () => {
    const first = stream();
    const second = stream();
    const sink = registerRemoteKeyFileSink({
      sessionKey: "agent:robin:acp:2",
      recipient: "robin",
      tag: "c".repeat(24),
      open: async () => first.keyFiles,
    });
    sink.use(first.keyFiles);
    await vaultWrites("agent:robin:acp:2");
    sink.use(null);
    sink.use(second.keyFiles);
    expect(sink.environment()).toEqual({});
    await vaultWrites("agent:robin:acp:2");
    expect(second.files.size).toBe(1);
    expect(Object.keys(sink.environment())).toEqual(["P1_KEY_FILE_GH"]);
  });

  // Security review of arc/ha-int 60122f12a3, M7: on a laptop whose Claude adapter also served another session, a
  // stopped session's key outlived its withdrawn grant, readable by the other until the adapter went.
  it("removes a key from the stream it was written to after the session left it, and from an old stream on a move", async () => {
    const shared = stream();
    const next = stream();
    const sink = registerRemoteKeyFileSink({
      sessionKey: "agent:robin:acp:3",
      recipient: "robin",
      tag: "d".repeat(24),
      open: async () => shared.keyFiles,
    });
    sink.use(shared.keyFiles);
    await vaultWrites("agent:robin:acp:3");
    expect(shared.files.size).toBe(1);
    // A stop: the session leaves the stream, which lives on for its sibling.
    sink.use(null);
    const withdrawn = await ensureRemoteHarnessKeyFiles({
      sessionKey: "agent:robin:acp:3",
      keys: [KEY],
      context: {} as never,
      service: {
        harnessHoldsUse: async () => false,
        resolveForRemoteHarnessKeyFile: async () => Buffer.from(""),
      } as never,
    });
    expect(withdrawn.withoutFile).toEqual([KEY]);
    expect(shared.files.size).toBe(0);

    await vaultWrites("agent:robin:acp:3");
    expect(shared.files.size).toBe(1);
    sink.use(next.keyFiles);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(shared.files.size).toBe(0);
  });
});
