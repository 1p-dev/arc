/**
 * The owner-side twin of the roster's share-name rule (security code review
 * W-3): every way a name enters an owner's row refuses what a member's
 * `checkRosterBody` would refuse, so an honest owner never signs a roster its
 * members refuse and a share is never silently bricked by its own name.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createA2aTestEnvironment, type A2aTestEnvironment } from "../a2a/a2a.test-helpers.js";
import { normalizeShareRequestChange } from "../canon/permission-requests-share.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { applyOwnedShareUpdate } from "./owner-update.js";
import { createOwnedShare } from "./owner.js";
import { updateShareSettings } from "./service.js";
import { HOSTILE_SHARE_NAMES, ownerShareRow, shareUuid } from "./sharing.test-helpers.js";
import { listShareDocuments } from "./store-documents.js";
import { getShareByLocalId, insertShare } from "./store.js";

let env: A2aTestEnvironment;

beforeEach(() => {
  env = createA2aTestEnvironment("sharing-share-name-");
});

afterEach(() => {
  env.dispose();
});

function shareCount(): number {
  return Number(
    (getPlayerOneDb().prepare("SELECT COUNT(*) AS n FROM shares").get() as { n: number } | undefined)?.n ?? 0,
  );
}

describe("an owner cannot create or rename a share to a name its members would refuse", () => {
  it.each(HOSTILE_SHARE_NAMES)("creating a share named with %s is refused before any row", async (_label, name) => {
    const before = shareCount();
    const result = await createOwnedShare({
      sessionKey: "agent:general:dashboard:owner-chat",
      name,
      documents: [{ tabId: "t" }],
      by: "operator",
      now: 1,
    });
    expect(result).toMatchObject({ ok: false, code: "invalid_settings" });
    expect(shareCount()).toBe(before);
  });

  it.each(HOSTILE_SHARE_NAMES)(
    "renaming a share to a name with %s is refused and the name stands",
    async (_label, name) => {
      const row = ownerShareRow({ name: "Agreement" });
      await insertShare(row);
      const share = getShareByLocalId(row.localId);
      if (!share) {
        throw new Error("no share");
      }
      const result = await applyOwnedShareUpdate(share, { name }, "operator", 2);
      expect(result).toMatchObject({ ok: false, code: "invalid_settings" });
      expect(getShareByLocalId(row.localId)).toMatchObject({ name: "Agreement", rosterNumber: share.rosterNumber });
    },
  );

  it.each(HOSTILE_SHARE_NAMES)(
    "a shares.update adding a tab and renaming with %s is refused invalid_settings before any document is added",
    async (_label, name) => {
      const row = ownerShareRow({ name: "Agreement" });
      await insertShare(row);
      const result = await updateShareSettings(
        { kind: "operator", connection: { personDriven: true } },
        { shareId: row.shareId, patch: { addTabs: [{ tabId: "tab-1" }], name } },
        2,
      );
      expect(result).toMatchObject({ ok: false, code: "invalid_settings" });
      expect(listShareDocuments(row.localId)).toEqual([]);
      expect(getShareByLocalId(row.localId)).toMatchObject({ name: "Agreement" });
    },
  );

  it.each(HOSTILE_SHARE_NAMES)(
    "the share card refuses a create or a rename with %s before any card",
    (_label, name) => {
      expect(
        normalizeShareRequestChange({
          kind: "share",
          action: "create",
          shareKind: "files",
          name,
          documents: [{ tabId: "t", workspaceId: "ws", path: "agreement.md" }],
          expiresInDays: 30,
        }),
      ).toMatchObject({ ok: false });
      expect(
        normalizeShareRequestChange({
          kind: "share",
          action: "update",
          shareId: shareUuid(),
          shareName: "Agreement",
          patch: { name },
        }),
      ).toMatchObject({ ok: false });
    },
  );

  it("the share card accepts an honest name, so the refusal is the name's", () => {
    expect(
      normalizeShareRequestChange({
        kind: "share",
        action: "update",
        shareId: shareUuid(),
        shareName: "Agreement",
        patch: { name: "Agreement, draft two" },
      }),
    ).toMatchObject({ ok: true });
  });
});
