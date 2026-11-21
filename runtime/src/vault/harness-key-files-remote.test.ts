/**
 * Key files for a harness on a paired computer (`harness-key-files-remote.ts`):
 * while the session's stream is registered, the one writer
 * (`ensureHarnessKeyFiles`) hands each key to the stream (lane E's `putKey`),
 * removes it when its grant goes (`removeKey`), and never answers or logs a
 * value. The hostile cases: a grant withdrawn, a key the Vault refuses, a
 * computer that will not take a key, and another session's sink.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { registerHarnessKeyFileSink, resetHarnessKeyFileSinksForTests } from "./harness-key-files-remote.js";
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
});
