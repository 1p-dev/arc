import { describe, expect, it } from "vitest";
import {
  PERMISSION_REQUEST_KINDS,
  describePermissionRequest,
  describePermissionRequestOutcome,
  normalizePermissionRequestChange,
  permissionRequestKindIsInstanceWide,
} from "./permission-requests.js";

/**
 * The trash-purge card: permanently deleting chats in the Trash is the operator's yes, on a card that names the
 * scope and the exact count it deletes. The change carries the digest of the exact keys, and only the shapes the
 * trash tool raises are accepted.
 */

const DIGEST = "0123456789abcdef".repeat(4);
const parties = { requester: "Nova", target: "Nova", self: true };

function normalized(raw: Record<string, unknown>) {
  const result = normalizePermissionRequestChange({ kind: "trash-purge", ...raw });
  if (!result.ok) {
    throw new Error(result.reason);
  }
  return result.change;
}

describe("the trash-purge permission request", () => {
  it("is a kind of its own, about the instance rather than an agent", () => {
    expect(PERMISSION_REQUEST_KINDS).toContain("trash-purge");
    expect(permissionRequestKindIsInstanceWide("trash-purge")).toBe(true);
  });

  it("names the scope and the exact count on the card, and says it cannot be undone", () => {
    const project = normalized({
      scope: "project",
      projectId: "p-1",
      projectName: "Scratch",
      count: 12,
      digest: DIGEST,
    });
    expect(describePermissionRequest(parties, project)).toBe(
      "Nova asks to permanently delete 12 chats in the Trash of the project Scratch, which cannot be undone",
    );
    const all = normalized({ scope: "all", includeHidden: true, count: 40, digest: DIGEST });
    expect(describePermissionRequest(parties, all)).toBe(
      "Nova asks to permanently delete 40 chats in the Trash, every project's, the runs the Trash page leaves out included, which cannot be undone",
    );
    const chosen = normalized({ scope: "selection", keys: ["agent:main:a", "agent:main:b"], count: 3, digest: DIGEST });
    expect(describePermissionRequest(parties, chosen)).toBe(
      "Nova asks to permanently delete 3 chats in the Trash: the 2 chosen and the linked child chats under them, which cannot be undone",
    );
    const one = normalized({ scope: "selection", keys: ["agent:main:a"], count: 1, digest: DIGEST });
    expect(describePermissionRequest(parties, one)).toBe(
      "Nova asks to permanently delete 1 chat chosen in the Trash, which cannot be undone",
    );
  });

  it("refuses a change the trash tool would not raise", () => {
    const refused = (raw: Record<string, unknown>) =>
      normalizePermissionRequestChange({ kind: "trash-purge", count: 1, digest: DIGEST, ...raw }).ok;
    expect(refused({ scope: "everything" })).toBe(false);
    expect(refused({ scope: "all", count: 0 })).toBe(false);
    expect(refused({ scope: "all", count: 1.5 })).toBe(false);
    expect(refused({ scope: "all", digest: "not-a-digest" })).toBe(false);
    expect(refused({ scope: "selection", keys: [] })).toBe(false);
    expect(refused({ scope: "selection", keys: ["agent:main:a", "agent:main:a"] })).toBe(false);
    expect(refused({ scope: "selection", keys: ["agent:main:a\nagent:main:b"] })).toBe(false);
    expect(refused({ scope: "selection", keys: Array.from({ length: 101 }, (_, i) => `agent:main:${i}`) })).toBe(false);
    expect(refused({ scope: "project", projectId: "p-1" })).toBe(false);
    expect(refused({ scope: "project", projectId: "p-1", projectName: "Two\nlines" })).toBe(false);
    // Fields a scope does not take are dropped, never carried onto the card.
    expect(normalized({ scope: "all", keys: ["agent:main:a"], projectId: "p-1", count: 2, digest: DIGEST })).toEqual({
      kind: "trash-purge",
      scope: "all",
      count: 2,
      digest: DIGEST,
    });
  });

  it("tells the asking agent what was deleted, what failed and what had left, or that nothing was", () => {
    const change = normalized({ scope: "project", projectId: "p-1", projectName: "Scratch", count: 3, digest: DIGEST });
    expect(
      describePermissionRequestOutcome(parties, change, "approved", {
        deleted: 2,
        failed: [{ key: "agent:main:x", error: "permanent_delete_unverified" }],
        left: [],
      }),
    ).toBe(
      "The operator approved your request: of the 3 chats in the Trash of the project Scratch, 2 were permanently deleted. 1 chat could not be deleted and is still listed in the Trash, though some of its files may already be gone: agent:main:x (permanent_delete_unverified). Tell the operator plainly, and continue the task.",
    );
    expect(
      describePermissionRequestOutcome(parties, change, "approved", { deleted: 2, failed: [], left: ["agent:main:y"] }),
    ).toContain("1 chat had left the Trash meanwhile and was not touched.");
    expect(describePermissionRequestOutcome(parties, change, "denied")).toMatch(
      /^The operator said no .* Nothing was deleted/,
    );
    expect(describePermissionRequestOutcome(parties, change, "expired")).toMatch(/so nothing was deleted/);
  });
});
