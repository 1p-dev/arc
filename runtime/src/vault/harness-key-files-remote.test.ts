/**
 * Key files for a harness on a paired computer (`harness-key-files-remote.ts`):
 * while the session's stream is registered, the one writer
 * (`ensureHarnessKeyFiles`) hands each key to the stream (lane E's `putKey`),
 * removes it when its grant goes (`removeKey`), and never answers or logs a
 * value. The hostile cases: a grant withdrawn, a key the Vault refuses, a
 * computer that will not take a key, and another session's sink.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  registerHarnessKeyFileSink,
  remoteHarnessKeyFileSinkSupportsOpenKeys,
  resetHarnessKeyFileSinksForTests,
} from "./harness-key-files-remote.js";
import {
  ensureHarnessKeyFiles,
  releaseHarnessKeyFiles,
  revalidateHarnessKeyFiles,
  stopHarnessKeyFileRevalidationForTests,
} from "./harness-key-files.js";
import type { HarnessKeyRef } from "./harness-key-refs.js";
import { VaultAccessDeniedError } from "./service.js";
import type { VaultAuthorizationContext } from "./types.js";

const SESSION = "agent:robin:acp:11111111-1111-4111-8111-111111111111";
const KEY: HarnessKeyRef = { itemId: "item-1", env: "P1_KEY_FILE_DEPLOY_TOKEN", label: "Deploy token" };
const SECRET = "deploy-stand-in-0123456789"; // secret-scan-ok: a stand-in, never a real key
/** The stream's own folder on the computer, as the companion answers it. */
const STREAM_DIR = "/home/sam/.sidekick/streams/s-1";

function fakes(options: { granted?: boolean; refuse?: boolean } = {}) {
  const state = { granted: options.granted ?? true, handed: [] as Buffer[], asked: [] as VaultAuthorizationContext[] };
  const service = {
    harnessHoldsUse: async (context: VaultAuthorizationContext) => {
      state.asked.push(context);
      return state.granted;
    },
    harnessGrantRevokedBy: () => undefined,
    resolveForRemoteHarnessKeyFile: async () => {
      if (options.refuse) {
        throw new VaultAccessDeniedError("policy_denied");
      }
      const material = Buffer.from(SECRET, "utf8");
      state.handed.push(material);
      return material;
    },
  };
  const deps = {
    getService: async () => service as never,
    readKeys: () => [KEY],
    projectOf: () => "project-a",
    runtimeIdentity: () => "uid:gateway",
    revalidateEveryMs: 0,
  };
  return { state, deps };
}

function sink(putKey?: (name: string, data: Uint8Array) => Promise<string>) {
  const written: Array<{ name: string; data: string }> = [];
  const removed: string[] = [];
  return {
    written,
    removed,
    sink: {
      putKey:
        putKey ??
        (async (name: string, data: Uint8Array) => {
          written.push({ name, data: Buffer.from(data).toString("utf8") });
          return `${STREAM_DIR}/${name}`;
        }),
      removeKey: async (name: string) => {
        removed.push(name);
        return true;
      },
    },
  };
}

afterEach(() => {
  resetHarnessKeyFileSinksForTests();
  stopHarnessKeyFileRevalidationForTests();
});

describe("key files for a harness on a paired computer", () => {
  it("are handed to the session's stream as the harness agent, and the turn gets their paths, never the value", async () => {
    const { state, deps } = fakes();
    const remote = sink();
    registerHarnessKeyFileSink({ sessionKey: SESSION, recipient: "robin", sink: remote.sink });

    const files = await ensureHarnessKeyFiles({ sessionKey: SESSION, harness: "claude", workdir: "/w" }, deps);

    expect(files?.environment).toEqual({ [KEY.env]: `${STREAM_DIR}/${KEY.env}` });
    expect(remote.written).toEqual([{ name: KEY.env, data: SECRET }]);
    expect(state.asked[0]).toMatchObject({ principalType: "harness", principalId: "robin" });
    expect(JSON.stringify(files)).not.toContain(SECRET);
    // The gateway's copy is zeroed once the computer has it.
    expect(state.handed[0]?.every((byte) => byte === 0)).toBe(true);
  });

  it("are written once and kept across turns", async () => {
    const { deps } = fakes();
    const remote = sink();
    registerHarnessKeyFileSink({ sessionKey: SESSION, recipient: "robin", sink: remote.sink });
    await ensureHarnessKeyFiles({ sessionKey: SESSION, harness: "claude", workdir: "/w" }, deps);
    await ensureHarnessKeyFiles({ sessionKey: SESSION, harness: "claude", workdir: "/w" }, deps);
    expect(remote.written).toHaveLength(1);
  });

  it("are taken off the computer when the grant is withdrawn, at the next turn or the next check", async () => {
    const { state, deps } = fakes();
    const remote = sink();
    registerHarnessKeyFileSink({ sessionKey: SESSION, recipient: "robin", sink: remote.sink });
    await ensureHarnessKeyFiles({ sessionKey: SESSION, harness: "claude", workdir: "/w" }, deps);

    state.granted = false;
    await revalidateHarnessKeyFiles(deps);
    expect(remote.removed).toEqual(["P1_KEY_FILE_DEPLOY_TOKEN"]);

    const next = await ensureHarnessKeyFiles({ sessionKey: SESSION, harness: "claude", workdir: "/w" }, deps);
    expect(next?.environment).toEqual({});
    expect(next?.notice).toContain("P1_KEY_FILE_DEPLOY_TOKEN");
  });

  it("are taken off the computer when the session is released", async () => {
    const { deps } = fakes();
    const remote = sink();
    registerHarnessKeyFileSink({ sessionKey: SESSION, recipient: "robin", sink: remote.sink });
    await ensureHarnessKeyFiles({ sessionKey: SESSION, harness: "claude", workdir: "/w" }, deps);
    await releaseHarnessKeyFiles(SESSION, "closed");
    expect(remote.removed).toEqual(["P1_KEY_FILE_DEPLOY_TOKEN"]);
  });

  it("hand nothing over for a key the Vault refuses, and say so in the turn's notice", async () => {
    const { deps } = fakes({ refuse: true });
    const remote = sink();
    registerHarnessKeyFileSink({ sessionKey: SESSION, recipient: "robin", sink: remote.sink });
    const files = await ensureHarnessKeyFiles({ sessionKey: SESSION, harness: "claude", workdir: "/w" }, deps);
    expect(remote.written).toEqual([]);
    expect(files?.notice).toContain("P1_KEY_FILE_DEPLOY_TOKEN");
  });

  it("fail the turn when the computer will not take a key, and still zero the value", async () => {
    const { state, deps } = fakes();
    const remote = sink(async () => {
      throw new Error("SIDEKICK_STREAM_UNKNOWN");
    });
    registerHarnessKeyFileSink({ sessionKey: SESSION, recipient: "robin", sink: remote.sink });
    await expect(
      ensureHarnessKeyFiles({ sessionKey: SESSION, harness: "claude", workdir: "/w" }, deps),
    ).rejects.toThrow("could not be prepared");
    expect(state.handed[0]?.every((byte) => byte === 0)).toBe(true);
  });

  it("go to the stream of their own session only", async () => {
    const { deps } = fakes();
    const other = sink();
    registerHarnessKeyFileSink({
      sessionKey: "agent:robin:acp:22222222-2222-4222-8222-222222222222",
      recipient: "robin",
      sink: other.sink,
    });
    const put = vi.fn();
    registerHarnessKeyFileSink({ sessionKey: SESSION, recipient: "robin", sink: { putKey: put, removeKey: vi.fn() } });
    put.mockResolvedValue("/p");
    await ensureHarnessKeyFiles({ sessionKey: SESSION, harness: "claude", workdir: "/w" }, deps);
    expect(other.written).toEqual([]);
    expect(put).toHaveBeenCalledTimes(1);
  });

  it("stages multiple keys in one openWithKeys call with zero putKey calls and zeroes every buffer", async () => {
    const key2: HarnessKeyRef = { itemId: "item-2", env: "P1_KEY_FILE_NPM_TOKEN", label: "NPM token" };
    const handed: Buffer[] = [];
    const openedBatches: Array<Array<{ env: string; value: string }>> = [];
    const putKey = vi.fn(async () => "/unexpected");
    const service = {
      harnessHoldsUse: async () => true,
      harnessGrantRevokedBy: () => undefined,
      resolveForRemoteHarnessKeyFile: async (_ctx: unknown, itemId: string) => {
        const material = Buffer.from(`secret-for-${itemId}`, "utf8");
        handed.push(material);
        return material;
      },
    };
    registerHarnessKeyFileSink({
      sessionKey: SESSION,
      recipient: "robin",
      sink: {
        putKey,
        removeKey: async () => true,
        supportsOpenKeys: () => true,
        openWithKeys: async (keys) => {
          openedBatches.push(keys.map((k) => ({ env: k.env, value: Buffer.from(k.data).toString("utf8") })));
          return Object.fromEntries(keys.map((k) => [k.env, `${STREAM_DIR}/${k.env}`]));
        },
      },
    });
    expect(remoteHarnessKeyFileSinkSupportsOpenKeys(SESSION)).toBe(true);

    const files = await ensureHarnessKeyFiles(
      { sessionKey: SESSION, harness: "codex", workdir: "/w" },
      {
        getService: async () => service as never,
        readKeys: () => [KEY, key2],
        projectOf: () => "project-a",
        runtimeIdentity: () => "uid:gateway",
        revalidateEveryMs: 0,
      },
    );

    expect(openedBatches).toEqual([
      [
        { env: KEY.env, value: "secret-for-item-1" },
        { env: key2.env, value: "secret-for-item-2" },
      ],
    ]);
    expect(putKey).not.toHaveBeenCalled();
    expect(files?.environment).toEqual({
      [KEY.env]: `${STREAM_DIR}/${KEY.env}`,
      [key2.env]: `${STREAM_DIR}/${key2.env}`,
    });
    expect(handed).toHaveLength(2);
    expect(handed.every((buf) => buf.every((byte) => byte === 0))).toBe(true);
  });

  it("zeroes key #1's resolved buffer when resolving key #2 fails during batch staging", async () => {
    const key2: HarnessKeyRef = { itemId: "item-2", env: "P1_KEY_FILE_NPM_TOKEN", label: "NPM token" };
    const handed: Buffer[] = [];
    const openWithKeys = vi.fn();
    const service = {
      harnessHoldsUse: async () => true,
      harnessGrantRevokedBy: () => undefined,
      resolveForRemoteHarnessKeyFile: async (_ctx: unknown, itemId: string) => {
        if (itemId === "item-2") {
          throw new Error("vault read failed");
        }
        const material = Buffer.from("secret-key-one", "utf8");
        handed.push(material);
        return material;
      },
    };
    registerHarnessKeyFileSink({
      sessionKey: SESSION,
      recipient: "robin",
      sink: { putKey: vi.fn(), removeKey: async () => true, openWithKeys },
    });

    await expect(
      ensureHarnessKeyFiles(
        { sessionKey: SESSION, harness: "codex", workdir: "/w" },
        {
          getService: async () => service as never,
          readKeys: () => [KEY, key2],
          projectOf: () => "project-a",
          runtimeIdentity: () => "uid:gateway",
          revalidateEveryMs: 0,
        },
      ),
    ).rejects.toThrow("could not be prepared");

    expect(openWithKeys).not.toHaveBeenCalled();
    expect(handed).toHaveLength(1);
    expect(handed[0]?.every((byte) => byte === 0)).toBe(true);
  });

  it("falls back to per-key putKey when openWithKeys returns null and zeroes all resolved buffers", async () => {
    const key2: HarnessKeyRef = { itemId: "item-2", env: "P1_KEY_FILE_NPM_TOKEN", label: "NPM token" };
    const handed: Buffer[] = [];
    const written: Array<{ name: string; value: string }> = [];
    const service = {
      harnessHoldsUse: async () => true,
      harnessGrantRevokedBy: () => undefined,
      resolveForRemoteHarnessKeyFile: async (_ctx: unknown, itemId: string) => {
        const material = Buffer.from(`fallback-secret-${itemId}`, "utf8");
        handed.push(material);
        return material;
      },
    };
    registerHarnessKeyFileSink({
      sessionKey: SESSION,
      recipient: "robin",
      sink: {
        putKey: async (name, data) => {
          written.push({ name, value: Buffer.from(data).toString("utf8") });
          return `${STREAM_DIR}/${name}`;
        },
        removeKey: async () => true,
        supportsOpenKeys: () => false,
        openWithKeys: async () => null,
      },
    });
    expect(remoteHarnessKeyFileSinkSupportsOpenKeys(SESSION)).toBe(false);

    const files = await ensureHarnessKeyFiles(
      { sessionKey: SESSION, harness: "codex", workdir: "/w" },
      {
        getService: async () => service as never,
        readKeys: () => [KEY, key2],
        projectOf: () => "project-a",
        runtimeIdentity: () => "uid:gateway",
        revalidateEveryMs: 0,
      },
    );

    expect(written).toEqual([
      { name: KEY.env, value: "fallback-secret-item-1" },
      { name: key2.env, value: "fallback-secret-item-2" },
    ]);
    expect(files?.environment).toEqual({
      [KEY.env]: `${STREAM_DIR}/${KEY.env}`,
      [key2.env]: `${STREAM_DIR}/${key2.env}`,
    });
    expect(handed).toHaveLength(2);
    expect(handed.every((buf) => buf.every((byte) => byte === 0))).toBe(true);
  });
});
