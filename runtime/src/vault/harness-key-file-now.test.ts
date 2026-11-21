/**
 * Vault "use" for a coding harness in the middle of its session
 * (`harness-key-file-now.ts`): the key is checked for the harness itself, joins
 * the session's keys and is written by the one key-file writer; the answer is a
 * path. The hostile cases: a key the harness is not granted, one granted to
 * someone else, a session already at its limit, a grant withdrawn as the file
 * is written, and a variable name that would collide with one already handed
 * to the harness.
 */

import { describe, expect, it, vi } from "vitest";
import { provideHarnessKeyFileNow } from "./harness-key-file-now.js";
import type { HarnessKeyRef } from "./harness-key-refs.js";
import { VaultAccessDeniedError } from "./service.js";
import type { VaultAuthorizationContext } from "./types.js";

const HARNESS = "agent:claude:acp:11111111-1111-4111-8111-111111111111";
const SECRET = "sk-live-abcdef0123456789"; // secret-scan-ok: a stand-in the code under test must never see

type Granted = Record<string, { id: string; title: string; holder: string }>;

function setup(options: { granted?: Granted; keys?: HarnessKeyRef[]; withdrawnOnWrite?: boolean } = {}) {
  const granted = options.granted ?? { "item-1": { id: "item-1", title: "Deploy token", holder: "claude" } };
  let keys = [...(options.keys ?? [])];
  const asked: VaultAuthorizationContext[] = [];
  const written: HarnessKeyRef[][] = [];
  const ensureFiles = vi.fn(async () => ({
    environment: options.withdrawnOnWrite
      ? {}
      : Object.fromEntries(keys.map((key) => [key.env, `/tmp/.player-one-vault-materials-1-1/${key.env}`])),
  }));
  const service = {
    checkItemAccess: async (context: VaultAuthorizationContext, input: { itemId: string; mode: string }) => {
      asked.push(context);
      const item = granted[input.itemId];
      if (!item || item.holder !== context.principalId || context.principalType !== "harness") {
        throw new VaultAccessDeniedError("denied");
      }
      return { allowed: true, item: { id: item.id, title: item.title } };
    },
  };
  const deps = {
    getService: async () => service as never,
    readKeys: () => keys,
    writeKeys: async (params: { sessionKey: string; keys: HarnessKeyRef[] }) => {
      written.push(params.keys);
      keys = params.keys;
      return true;
    },
    projectOf: () => "project-a",
    ensureFiles,
  };
  return { deps, asked, written, ensureFiles };
}

const input = { sessionKey: HARNESS, harness: "claude", workdir: "/home/node/.1p/workspaces/claude", itemId: "item-1" };

describe("a key file for a harness, mid-session", () => {
  it("is asked of the Vault as the harness itself, in its session's project", async () => {
    const { deps, asked } = setup();
    await provideHarnessKeyFileNow(input, deps);
    expect(asked[0]).toMatchObject({
      principalType: "harness",
      principalId: "claude",
      projectId: "project-a",
      sessionKey: HARNESS,
    });
  });

  it("joins the session's keys and answers with the file's path, never the key", async () => {
    const { deps, written, ensureFiles } = setup();
    const answer = await provideHarnessKeyFileNow(input, deps);

    expect(answer).toEqual({
      ok: true,
      key: { itemId: "item-1", env: "P1_KEY_FILE_DEPLOY_TOKEN", label: "Deploy token" },
      path: "/tmp/.player-one-vault-materials-1-1/P1_KEY_FILE_DEPLOY_TOKEN",
    });
    expect(written).toEqual([[{ itemId: "item-1", env: "P1_KEY_FILE_DEPLOY_TOKEN", label: "Deploy token" }]]);
    expect(ensureFiles).toHaveBeenCalledWith({ sessionKey: HARNESS, harness: "claude", workdir: input.workdir });
    expect(JSON.stringify(answer)).not.toContain(SECRET);
  });

  it("reuses a key the session already holds, without writing its keys again", async () => {
    const held = { itemId: "item-1", env: "P1_KEY_FILE_DEPLOY_TOKEN", label: "Deploy token" };
    const { deps, written } = setup({ keys: [held] });
    const answer = await provideHarnessKeyFileNow(input, deps);
    expect(answer.ok && answer.key).toEqual(held);
    expect(written).toEqual([]);
  });

  it("never takes a variable another of the session's keys already has", async () => {
    const other = { itemId: "item-0", env: "P1_KEY_FILE_DEPLOY_TOKEN", label: "Deploy token" };
    const { deps } = setup({ keys: [other] });
    const answer = await provideHarnessKeyFileNow(input, deps);
    expect(answer.ok && answer.key.env).toBe("P1_KEY_FILE_DEPLOY_TOKEN_2");
  });

  it("is refused, and nothing written, for a key not granted to this harness", async () => {
    const { deps, written, ensureFiles } = setup({
      granted: { "item-1": { id: "item-1", title: "Deploy token", holder: "codex" } },
    });
    const answer = await provideHarnessKeyFileNow(input, deps);
    expect(answer).toMatchObject({ ok: false, reason: "not_granted" });
    expect(written).toEqual([]);
    expect(ensureFiles).not.toHaveBeenCalled();
  });

  it("is refused for an item that does not exist, in the same words", async () => {
    const { deps } = setup();
    const missing = await provideHarnessKeyFileNow({ ...input, itemId: "nope" }, deps);
    const other = await provideHarnessKeyFileNow(
      input,
      setup({ granted: { "item-1": { id: "item-1", title: "x", holder: "codex" } } }).deps,
    );
    expect(missing.ok ? "" : missing.message).toBe(other.ok ? "-" : other.message);
  });

  it("is refused once the session holds as many keys as one session may", async () => {
    const keys = Array.from({ length: 8 }, (_, n) => ({ itemId: `k${n}`, env: `P1_KEY_FILE_K${n}`, label: `k${n}` }));
    const { deps, written } = setup({ keys });
    const answer = await provideHarnessKeyFileNow(input, deps);
    expect(answer).toMatchObject({ ok: false, reason: "too_many_keys" });
    expect(written).toEqual([]);
  });

  it("is refused when the grant goes as the file is written", async () => {
    const { deps } = setup({ withdrawnOnWrite: true });
    expect(await provideHarnessKeyFileNow(input, deps)).toMatchObject({ ok: false, reason: "not_granted" });
  });
});
