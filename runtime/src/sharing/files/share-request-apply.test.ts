import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createA2aTestEnvironment, type A2aTestEnvironment } from "../../a2a/a2a.test-helpers.js";
import type { ShareRequestChange } from "../../canon/permission-requests-share.js";
import type { PermissionRequestRecord } from "../../permission-requests/registry.js";
import { ownerShareRow } from "../sharing.test-helpers.js";
import { getShareByLocalId, insertShare } from "../store.js";
import { applyShareRequest } from "./share-request-apply.js";

let env: A2aTestEnvironment;

beforeEach(() => {
  env = createA2aTestEnvironment("sharing-request-apply-");
});

afterEach(() => {
  env.dispose();
});

const ASKING_CHAT = "agent:general:dashboard:asking";

function record(change: ShareRequestChange): PermissionRequestRecord {
  return {
    id: "decision-1",
    requesterId: "general",
    requesterName: "General",
    targetId: "general",
    targetName: "General",
    change,
    question: "General asks to change a share",
    asked: "change a share",
    sessionKey: ASKING_CHAT,
    status: "approved",
    createdAtMs: 1,
    expiresAtMs: 2,
  };
}

describe("an approved share card acts only on a share the asking chat owns (security code review, note 20)", () => {
  it.each([
    [
      "a rename",
      (shareId: string): ShareRequestChange => ({
        kind: "share",
        action: "update",
        shareId,
        shareName: "a name the model chose",
        patch: { name: "renamed" },
      }),
    ],
    [
      "an added document",
      (shareId: string): ShareRequestChange => ({
        kind: "share",
        action: "add",
        shareId,
        shareName: "a name the model chose",
        documents: [{ tabId: "t", workspaceId: "ws", path: "notes.md" }],
      }),
    ],
  ])("%s naming another chat's share is refused at apply and nothing changes", async (_label, changeFor) => {
    const other = ownerShareRow({ name: "Agreement", localSessionKey: "agent:general:dashboard:other" });
    await insertShare(other);
    const before = getShareByLocalId(other.localId);
    const change = changeFor(other.shareId);
    await expect(applyShareRequest(record(change), change)).rejects.toThrow(/not one this chat owns/);
    expect(getShareByLocalId(other.localId)).toEqual(before);
  });

  it("a rename of the asking chat's own share passes the binding", async () => {
    const own = ownerShareRow({ name: "Agreement", localSessionKey: ASKING_CHAT });
    await insertShare(own);
    const change: ShareRequestChange = {
      kind: "share",
      action: "update",
      shareId: own.shareId,
      shareName: "Agreement",
      patch: { showPresence: false },
    };
    await expect(applyShareRequest(record(change), change)).resolves.toBeUndefined();
    expect(getShareByLocalId(own.localId)?.showPresence).toBe(false);
  });
});
