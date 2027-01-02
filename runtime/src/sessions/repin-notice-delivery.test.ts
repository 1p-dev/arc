import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { resolveAuthStorePath } from "../agents/auth-profiles/paths.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  ensureAuthProfileStore,
  saveAuthProfileStore,
} from "../agents/auth-profiles/store.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import { buildRepinNoticePayload, pendingRepinNotice, visibleRepinNotice } from "./repin-notice-delivery.js";

const TRIAL_NOTICE = {
  oldModel: "anthropic/claude-haiku-5-5",
  newModel: "player-one-trial/player-one-ai",
  reason: "No longer enabled",
  at: 1_700_000_000_000,
};

function sessionWith(repinNotice: SessionEntry["repinNotice"]): SessionEntry {
  return { sessionId: "sess-1", updatedAt: 1, repinNotice };
}

describe("visibleRepinNotice and pendingRepinNotice for a removed free trial", () => {
  it("hides a notice naming player-one-trial as newModel once the trial account is gone, without mutating the entry", async () => {
    await withStateDirEnv("repin-trial-gone-", async () => {
      saveAuthProfileStore({ version: 1, profiles: {} });
      clearRuntimeAuthProfileStoreSnapshots();

      const entry = sessionWith(TRIAL_NOTICE);
      expect(visibleRepinNotice(entry.repinNotice)).toBeUndefined();
      expect(pendingRepinNotice(entry)).toBeUndefined();
      expect(buildRepinNoticePayload({ entry })).toBeUndefined();
      // Stored entry stays intact for routing/authority readers, so the notice comes back if the trial returns.
      expect(entry.repinNotice).toEqual(TRIAL_NOTICE);

      saveAuthProfileStore({
        version: 1,
        profiles: {
          "player-one-trial:plan-free-trial": {
            type: "api_key",
            provider: "player-one-trial",
            key: "sk-trial-fixture", // secret-scan-ok: inert fixture
          },
        },
      });
      clearRuntimeAuthProfileStoreSnapshots();
      expect(visibleRepinNotice(entry.repinNotice)).toEqual(TRIAL_NOTICE);
      expect(pendingRepinNotice(entry)).toEqual(TRIAL_NOTICE);
    });
  });

  it("keeps the notice while the free trial account is still connected or when the store is unreadable", async () => {
    await withStateDirEnv("repin-trial-present-", async () => {
      saveAuthProfileStore({
        version: 1,
        profiles: {
          "player-one-trial:plan-free-trial": {
            type: "api_key",
            provider: "player-one-trial",
            key: "sk-trial-fixture", // secret-scan-ok: inert fixture
          },
        },
      });
      clearRuntimeAuthProfileStoreSnapshots();

      const entry = sessionWith(TRIAL_NOTICE);
      expect(visibleRepinNotice(entry.repinNotice)).toEqual(TRIAL_NOTICE);
      expect(pendingRepinNotice(entry)).toEqual(TRIAL_NOTICE);

      // Unreadable store fails safe: notice is not hidden.
      const file = resolveAuthStorePath();
      const intact = fs.readFileSync(file, "utf8");
      fs.writeFileSync(file, "{ damaged", "utf8");
      clearRuntimeAuthProfileStoreSnapshots();
      try {
        expect(visibleRepinNotice(entry.repinNotice)).toEqual(TRIAL_NOTICE);
      } finally {
        fs.writeFileSync(file, intact, "utf8");
        clearRuntimeAuthProfileStoreSnapshots();
        ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
      }
    });
  });

  it("never hides notices for other providers, a paid Player One plan, or when the trial is only oldModel", async () => {
    await withStateDirEnv("repin-other-providers-", async () => {
      saveAuthProfileStore({ version: 1, profiles: {} });
      clearRuntimeAuthProfileStoreSnapshots();

      for (const notice of [
        { ...TRIAL_NOTICE, newModel: "openai/gpt-6-luna" },
        { ...TRIAL_NOTICE, newModel: "player-one-provider/player-one-ai" },
        { ...TRIAL_NOTICE, oldModel: "player-one-trial/player-one-ai", newModel: "anthropic/claude-haiku-5-5" },
      ]) {
        expect(visibleRepinNotice(notice)).toEqual(notice);
        expect(pendingRepinNotice(sessionWith(notice))).toEqual(notice);
      }
    });
  });
});
