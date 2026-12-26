/**
 * A compaction before a turn pays from the turn's accounts. It waits for the lanes first, and once they are free it
 * reads again whether the account the route names was removed in Arc: then only the chat's own account may pay.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RemovedAccountCause } from "../routing/removed-accounts.js";
import {
  getApiKeyForModelMock,
  loadCompactHooksHarness,
  resetCompactHooksHarnessMocks,
} from "./compact.hooks.harness.js";

const NAMED = "anthropic:named";
const OWN = "anthropic:own";
const THIRD = "anthropic:third";

describe("the account a compaction before a turn pays from", () => {
  let compact: Awaited<ReturnType<typeof loadCompactHooksHarness>>["compactEmbeddedPiSessionDirect"];
  let store: typeof import("../auth-profiles/store.js");
  let paths: typeof import("../auth-profiles/paths.js");
  let routing: typeof import("../routing/store.js");
  let removals: typeof import("../routing/removed-accounts.js");
  let dir = "";

  beforeAll(async () => {
    ({ compactEmbeddedPiSessionDirect: compact } = await loadCompactHooksHarness());
    // From the graph the compaction was loaded in: the harness resets the modules.
    store = await import("../auth-profiles/store.js");
    paths = await import("../auth-profiles/paths.js");
    routing = await import("../routing/store.js");
    removals = await import("../routing/removed-accounts.js");
  });

  beforeEach(() => {
    resetCompactHooksHarnessMocks();
    getApiKeyForModelMock.mockClear();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "compact-route-account-"));
    vi.stubEnv("HOME", dir);
    vi.stubEnv("PLAYER_ONE_STATE_DIR", dir);
    vi.stubEnv("PLAYER_ONE_AUTH_SINGLE_STORE", "1");
    paths.recheckAuthSingleStoreEnabled();
    routing.setRoutingDbPathForTests(path.join(dir, "routing.db"));
  });

  afterEach(() => {
    routing.setRoutingDbPathForTests(null);
    store.clearRuntimeAuthProfileStoreSnapshots();
    vi.unstubAllEnvs();
    paths.recheckAuthSingleStoreEnabled();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function compactWith(accounts: string[], stored: string[], removedBy?: RemovedAccountCause) {
    store.saveAuthProfileStore(
      {
        version: 1,
        profiles: Object.fromEntries(
          stored.map((id) => [id, { type: "api_key" as const, provider: "anthropic", key: `sk-${id.length}` }]), // secret-scan-ok
        ),
      },
      dir,
    );
    store.clearRuntimeAuthProfileStoreSnapshots();
    if (removedBy) {
      removals.recordRemovedAccounts([NAMED], removedBy);
    }
    const onRemoved = vi.fn();
    const result = await compact({
      sessionId: "session-1",
      sessionKey: "agent:main:session-1",
      sessionFile: path.join(dir, "session.jsonl"),
      workspaceDir: dir,
      agentDir: dir,
      provider: "anthropic",
      model: "claude-opus-5-5",
      allowedProfileIds: accounts,
      routeAccount: { profileId: NAMED, onRemoved },
    });
    const paidBy = getApiKeyForModelMock.mock.calls.map(
      ([call]) => (call as { allowedProfiles?: readonly string[] } | undefined)?.allowedProfiles,
    );
    return { result, onRemoved, paidBy };
  }

  it("is one of the turn's own list while the route's account is there", async () => {
    const { onRemoved, paidBy } = await compactWith([OWN, NAMED, THIRD], [OWN, NAMED, THIRD]);
    expect(paidBy[0]).toEqual([OWN, NAMED, THIRD]);
    expect(onRemoved).not.toHaveBeenCalled();
  });

  it("is the chat's own alone once the route's was removed in Arc, and the turn is told", async () => {
    const { onRemoved, paidBy } = await compactWith([OWN, NAMED, THIRD], [OWN, THIRD], "operator");
    expect(paidBy[0]).toEqual([OWN]);
    expect(onRemoved).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ profileId: NAMED }), OWN);
  });

  it("is none when the chat has no account of its own then", async () => {
    const { result, onRemoved, paidBy } = await compactWith([NAMED, THIRD], [THIRD], "operator");
    expect(paidBy).toEqual([]);
    expect(result).toMatchObject({ ok: false, compacted: false });
    expect(onRemoved).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ profileId: NAMED }), undefined);
  });

  it("is one of the turn's own list when the router dropped the route's", async () => {
    const { onRemoved, paidBy } = await compactWith([NAMED, THIRD], [THIRD], "router-dropped");
    expect(paidBy[0]).toEqual([NAMED, THIRD]);
    expect(onRemoved).not.toHaveBeenCalled();
  });
});
