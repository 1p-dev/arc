import { afterEach, describe, expect, it } from "vitest";
import {
  hasRemoteRunNoticeSink,
  removeRemoteRunNoticeUrlFile,
  resetRemoteRunNoticeSinksForTests,
  writeRemoteRunNoticeUrlFile,
} from "../../run-notice/remote-url-file.js";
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
  resetRemoteRunNoticeSinksForTests();
});

/** A stream's key verbs, refusing a name the stream would (Sidekick's `valid_key_name`): one folder for its sessions. */
function stream(id = "f1") {
  const files = new Map<string, string>();
  const keyFiles: AcpChannelKeyFiles = {
    putKey: async (name, data) => {
      if (!/^[a-z0-9._-]{1,64}$/u.test(name)) {
        throw new Error(`refused key name ${name}`);
      }
      files.set(name, Buffer.from(data).toString("utf8"));
      return `/home/sam/.sidekick/keys/${id}/${name}`;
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

  it("re-opens and writes keys onto the new stream when the Vault runs before the turn after an ended stream", async () => {
    const first = stream("s1");
    const second = stream("s2");
    let currentStream = first;
    let opens = 0;
    const sink = registerRemoteKeyFileSink({
      sessionKey: "agent:robin:acp:2",
      recipient: "robin",
      tag: "c".repeat(24),
      open: async () => {
        opens += 1;
        sink.use(currentStream.keyFiles);
        return currentStream.keyFiles;
      },
    });
    const turn1 = await vaultWrites("agent:robin:acp:2");
    expect(opens).toBe(1);
    expect(first.files.size).toBe(1);
    expect(turn1.environment.P1_KEY_FILE_GH).toContain("/s1/");

    // Production order after reclaim / idle release / adapter crash: the old stream ends and its sink is invalidated
    // before the next turn arrives; the manager then runs ensureRemoteHarnessKeyFiles BEFORE the turn opens the new stream.
    sink.invalidate();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(first.files.size).toBe(0);
    expect(sink.environment()).toEqual({});
    currentStream = second;

    const turn2 = await vaultWrites("agent:robin:acp:2");
    expect(opens).toBe(2);
    expect(second.files.size).toBe(1);
    expect(turn2.environment.P1_KEY_FILE_GH).toContain("/s2/");
    expect(sink.environment().P1_KEY_FILE_GH).toBe(turn2.environment.P1_KEY_FILE_GH);
    expect(sink.environment().P1_KEY_FILE_GH).not.toBe(turn1.environment.P1_KEY_FILE_GH);
  });

  it("reports writing() while a putKey write is in flight", async () => {
    let releasePut: () => void = () => {};
    const slow: AcpChannelKeyFiles = {
      putKey: async (name) => {
        await new Promise<void>((resolve) => {
          releasePut = resolve;
        });
        return `/home/sam/.sidekick/keys/slow/${name}`;
      },
      removeKey: async () => true,
    };
    const sink = registerRemoteKeyFileSink({
      sessionKey: "agent:robin:acp:writing",
      recipient: "robin",
      tag: "a1".repeat(12),
      open: async () => slow,
    });
    sink.use(slow);
    expect(sink.writing()).toBe(false);
    const pending = vaultWrites("agent:robin:acp:writing");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sink.writing()).toBe(true);
    releasePut();
    await pending;
    expect(sink.writing()).toBe(false);
  });

  it("does not re-register with the Vault if invalidated after release", () => {
    const sink = registerRemoteKeyFileSink({
      sessionKey: "agent:robin:acp:released",
      recipient: "robin",
      tag: "e".repeat(24),
      open: async () => stream("s0").keyFiles,
    });
    sink.release();
    sink.invalidate();
    expect(hasHarnessKeyFileSink("agent:robin:acp:released")).toBe(false);
  });

  it("starts afresh when moved directly onto a new shared stream", async () => {
    const first = stream("s1");
    const second = stream("s2");
    const sink = registerRemoteKeyFileSink({
      sessionKey: "agent:robin:acp:2b",
      recipient: "robin",
      tag: "f".repeat(24),
      open: async () => first.keyFiles,
    });
    sink.use(first.keyFiles);
    await vaultWrites("agent:robin:acp:2b");
    sink.use(null);
    sink.use(second.keyFiles);
    expect(sink.environment()).toEqual({});
    await vaultWrites("agent:robin:acp:2b");
    expect(second.files.size).toBe(1);
    expect(sink.environment().P1_KEY_FILE_GH).toContain("/s2/");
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

  it("stages keys via openWithKeys, marks deliveredInEnv, supports removeKey by same name, and resets on invalidate", async () => {
    const first = stream("s-open");
    const openCalls: Array<Array<{ name: string; env: string; value: string }>> = [];
    const sink = registerRemoteKeyFileSink({
      sessionKey: "agent:robin:acp:open-keys-1",
      recipient: "robin",
      tag: "a1b2c3d4e5f6000011112222",
      open: async () => {
        throw new Error("putKey open should not be called");
      },
      openWithKeys: async (keys) => {
        openCalls.push(keys.map((k) => ({ name: k.name, env: k.env, value: Buffer.from(k.data).toString("utf8") })));
        const openKeyPaths: Record<string, string> = {};
        for (const k of keys) {
          first.files.set(k.name, Buffer.from(k.data).toString("utf8"));
          openKeyPaths[k.name] = `/home/sam/.sidekick/keys/s-open/${k.name}`;
        }
        sink.use(first.keyFiles);
        return { openKeyPaths };
      },
      supportsOpenKeys: () => true,
    });

    const written = await vaultWrites("agent:robin:acp:open-keys-1");
    expect(openCalls).toEqual([
      [
        {
          name: "a1b2c3d4e5f6.p1_key_file_gh",
          env: "P1_KEY_FILE_GH",
          value: "material-of-agent:robin:acp:open-keys-1",
        },
      ],
    ]);
    expect(sink.deliveredInEnv()).toBe(true);
    expect(written.environment).toEqual({
      P1_KEY_FILE_GH: "/home/sam/.sidekick/keys/s-open/a1b2c3d4e5f6.p1_key_file_gh",
    });
    expect(sink.environment()).toEqual(written.environment);

    // Mid-session withdrawal uses the exact same remoteKeyName on removeKey.
    const withdrawn = await ensureRemoteHarnessKeyFiles({
      sessionKey: "agent:robin:acp:open-keys-1",
      keys: [KEY],
      context: {} as never,
      service: {
        harnessHoldsUse: async () => false,
        resolveForRemoteHarnessKeyFile: async () => Buffer.from(""),
      } as never,
    });
    expect(withdrawn.withoutFile).toEqual([KEY]);
    expect(first.files.size).toBe(0);

    // Invalidate resets deliveredInEnv so the next stream can be judged fresh.
    sink.invalidate();
    expect(sink.deliveredInEnv()).toBe(false);
    expect(sink.environment()).toEqual({});
  });

  it("refuses non-P1_KEY_FILE_* env names in openWithKeys", async () => {
    registerRemoteKeyFileSink({
      sessionKey: "agent:robin:acp:open-keys-bad-env",
      recipient: "robin",
      tag: "b".repeat(24),
      open: async () => stream().keyFiles,
      openWithKeys: async () => ({ openKeyPaths: {} }),
    });
    await expect(
      ensureRemoteHarnessKeyFiles({
        sessionKey: "agent:robin:acp:open-keys-bad-env",
        keys: [{ itemId: "item-bad", env: "PATH", label: "Bad" }],
        context: {} as never,
        service: {
          harnessHoldsUse: async () => true,
          resolveForRemoteHarnessKeyFile: async () => Buffer.from("secret"),
        } as never,
      }),
    ).rejects.toThrow(/P1_KEY_FILE_/u);
  });

  it("keeps distinct <=64-char key names when two long env names share their first 50+ characters", async () => {
    const first = stream("s-long");
    const openCalls: Array<Array<{ name: string; env: string }>> = [];
    const sink = registerRemoteKeyFileSink({
      sessionKey: "agent:robin:acp:open-keys-long-names",
      recipient: "robin",
      tag: "a1b2c3d4e5f6000011112222",
      open: async () => first.keyFiles,
      openWithKeys: async (keys) => {
        openCalls.push(keys.map((k) => ({ name: k.name, env: k.env })));
        const openKeyPaths: Record<string, string> = {};
        for (const k of keys) {
          first.files.set(k.name, Buffer.from(k.data).toString("utf8"));
          openKeyPaths[k.name] = `/home/sam/.sidekick/keys/s-long/${k.name}`;
        }
        sink.use(first.keyFiles);
        return { openKeyPaths };
      },
      supportsOpenKeys: () => true,
    });

    const longKeys: HarnessKeyRef[] = [
      {
        itemId: "item-a",
        env: "P1_KEY_FILE_PRODUCTION_GITHUB_DEPLOY_TOKEN_FOR_ARC_A",
        label: "Production GitHub deploy token for arc A",
      },
      {
        itemId: "item-b",
        env: "P1_KEY_FILE_PRODUCTION_GITHUB_DEPLOY_TOKEN_FOR_ARC_B",
        label: "Production GitHub deploy token for arc B",
      },
      {
        itemId: "item-b2",
        env: "P1_KEY_FILE_PRODUCTION_GITHUB_DEPLOY_TOKEN_FOR_ARC_A_2",
        label: "Production GitHub deploy token for arc A (2)",
      },
    ];
    const written = await ensureRemoteHarnessKeyFiles({
      sessionKey: "agent:robin:acp:open-keys-long-names",
      keys: longKeys,
      context: {} as never,
      service: {
        harnessHoldsUse: async () => true,
        resolveForRemoteHarnessKeyFile: async (_ctx: unknown, itemId: string) => Buffer.from(`secret-${itemId}`),
      } as never,
    });
    expect(openCalls).toHaveLength(1);
    const names = openCalls[0]?.map((k) => k.name) ?? [];
    expect(names).toHaveLength(3);
    expect(new Set(names).size).toBe(3);
    for (const name of names) {
      expect(name.length).toBeLessThanOrEqual(64);
      expect(name).toMatch(/^[a-z0-9._-]+$/u);
    }
    expect(Object.keys(written.environment)).toHaveLength(3);

    // Withdrawing one key removes only that key's file, never its sibling.
    await ensureRemoteHarnessKeyFiles({
      sessionKey: "agent:robin:acp:open-keys-long-names",
      keys: longKeys,
      context: {} as never,
      service: {
        harnessHoldsUse: async (_ctx: unknown, itemId: string) => itemId !== "item-a",
        resolveForRemoteHarnessKeyFile: async () => Buffer.from(""),
      } as never,
    });
    expect(first.files.size).toBe(2);
    expect(first.files.has(names[0])).toBe(false);
    expect(first.files.has(names[1])).toBe(true);
    expect(first.files.has(names[2])).toBe(true);

    // Same collision-free behavior on the post-spawn key.put path (older Sidekick / shared adapter).
    const putStream = stream("s-long-put");
    const putSink = registerRemoteKeyFileSink({
      sessionKey: "agent:robin:acp:put-long-names",
      recipient: "robin",
      tag: "a1b2c3d4e5f6000011112222",
      open: async () => putStream.keyFiles,
      supportsOpenKeys: () => false,
    });
    putSink.use(putStream.keyFiles);
    const putWritten = await ensureRemoteHarnessKeyFiles({
      sessionKey: "agent:robin:acp:put-long-names",
      keys: longKeys,
      context: {} as never,
      service: {
        harnessHoldsUse: async () => true,
        resolveForRemoteHarnessKeyFile: async (_ctx: unknown, itemId: string) => Buffer.from(`secret-${itemId}`),
      } as never,
    });
    expect(putStream.files.size).toBe(3);
    expect(new Set(Object.values(putWritten.environment)).size).toBe(3);
    expect(putStream.files.get(names[0])).toBe("secret-item-a");
    expect(putStream.files.get(names[1])).toBe("secret-item-b");
    expect(putStream.files.get(names[2])).toBe("secret-item-b2");

    // Withdrawing item-a on key.put removes only item-a's file and leaves item-b and item-b2 intact.
    await ensureRemoteHarnessKeyFiles({
      sessionKey: "agent:robin:acp:put-long-names",
      keys: longKeys,
      context: {} as never,
      service: {
        harnessHoldsUse: async (_ctx: unknown, itemId: string) => itemId !== "item-a",
        resolveForRemoteHarnessKeyFile: async () => Buffer.from(""),
      } as never,
    });
    expect(putStream.files.size).toBe(2);
    expect(putStream.files.has(names[0])).toBe(false);
    expect(putStream.files.has(names[1])).toBe(true);
    expect(putStream.files.has(names[2])).toBe(true);
  });

  it("delivers run-notice URL files on the paired stream without polluting Vault key env, and cleans them up on remove, switch and release", async () => {
    const first = stream("s-rn-1");
    const second = stream("s-rn-2");
    const sessionKey = "agent:robin:acp:rn-stream";
    const noticeUrl = "https://arc.example.com/webhooks/rn_PairedStreamToken01234"; // secret-scan-ok: synthetic fixture
    const sink = registerRemoteKeyFileSink({
      sessionKey,
      recipient: "robin",
      tag: "f".repeat(24),
      open: async () => first.keyFiles,
    });
    sink.use(first.keyFiles);
    expect(hasRemoteRunNoticeSink(sessionKey)).toBe(true);

    const writtenPath = await writeRemoteRunNoticeUrlFile(sessionKey, "whk_abc123", noticeUrl);
    expect(writtenPath).toMatch(/^\/home\/sam\/\.sidekick\/keys\/s-rn-1\/[a-z0-9._-]+$/u);
    expect([...first.files.values()]).toEqual([`${noticeUrl}\n`]);
    // Must never appear in the harness's Vault P1_KEY_FILE_* environment map.
    expect(sink.environment()).toEqual({});

    expect(await removeRemoteRunNoticeUrlFile("whk_abc123")).toBe(true);
    expect(first.files.size).toBe(0);

    // A second notice left on the first stream is cleaned off it when the session switches streams.
    await writeRemoteRunNoticeUrlFile(sessionKey, "whk_def456", noticeUrl);
    expect(first.files.size).toBe(1);
    sink.use(second.keyFiles);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(first.files.size).toBe(0);

    // A notice on the second stream is cleaned off when the session is released.
    await writeRemoteRunNoticeUrlFile(sessionKey, "whk_ghi789", noticeUrl);
    expect(second.files.size).toBe(1);
    sink.release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(second.files.size).toBe(0);
    expect(hasRemoteRunNoticeSink(sessionKey)).toBe(false);
  });
});
