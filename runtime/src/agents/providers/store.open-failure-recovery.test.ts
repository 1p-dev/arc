import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { flushModelProviderCaches } from "../model-provider-cache.js";
import {
  closeProvidersStore,
  countProviders,
  readProviders,
  setProvidersDbPathForTests,
  upsertProvider,
} from "./store.js";

// #561. The store fails open on purpose, and latches so a broken disk does not
// turn every read into a failing open. What was missing is the other half: a
// way out of the latch. `resetProvidersStoreFailure` existed and nothing called
// it, so one bad second degraded provider connection for the life of the
// process -- provider data served from openclaw.json until the runtime
// restarted, however transient the original failure was.
//
// The routing store's identical latch is cleared by `flushRouterCaches`. This
// pins the providers equivalent: the unified model/provider cache flush, which
// exists precisely to clear "every in-process cache that can make the runtime
// serve a stale view of models or providers". A latched-off store is the most
// complete version of that staleness.

describe("providers store recovery after a failed open", () => {
  let root: string;
  let obstruction: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "providers-open-fail-"));
    // A FILE where the store needs a DIRECTORY. `open()` calls mkdirSync on the
    // parent, which throws ENOTDIR -- the shape of a transient failure: an
    // obstruction that is gone a moment later, exactly like a held lock or a
    // disk that recovers.
    obstruction = path.join(root, "state");
    fs.writeFileSync(obstruction, "not a directory");
    setProvidersDbPathForTests(path.join(obstruction, "providers.db"));
  });

  afterEach(() => {
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });

  it("stays degraded on its own after the cause has gone, which is what the latch is for", () => {
    expect(readProviders()).toEqual([]);
    expect(countProviders()).toBe(0);

    fs.rmSync(obstruction);

    // The disk is fine now and the store still refuses: the latch, not the
    // filesystem. Without this the recovery test below would prove nothing,
    // because a store that retried every call would pass it by accident.
    expect(readProviders()).toEqual([]);
    expect(() => upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator")).toThrow(
      /providers store unavailable/,
    );
  });

  it("re-opens on the unified model/provider cache flush", () => {
    expect(readProviders()).toEqual([]);
    fs.rmSync(obstruction);

    flushModelProviderCaches();

    upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
    expect(countProviders()).toBe(1);
    expect(readProviders().map((p) => p.id)).toEqual(["anthropic"]);
  });

  it("reports the reset in the flush result, where the operator reads it", () => {
    // The defect came in by a reset that was exported and never called: nothing
    // failed, nothing was logged, and the only way to notice was to grep for
    // callers. The flush result is a list the RPC hands back to the operator,
    // so naming the reset there means a future edit that drops it changes an
    // asserted value rather than passing in silence.
    expect(flushModelProviderCaches().cleared).toContain("providers-store-open");
  });
});
