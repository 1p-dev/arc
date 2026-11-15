/**
 * An agent never turns Live or the files on by itself: it suggests a copy on
 * the operator's card, with what it suggests on the card, and only the
 * approved card makes the copy, with those settings and its link in the
 * card's copy box, never in the agent's text.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { ShareRequestChange } from "../../canon/permission-requests-share.js";
import type { PermissionRequestRecord } from "../../permission-requests/registry.js";

const created = vi.hoisted(() => [] as Array<{ authority: unknown; input: unknown }>);

vi.mock("./arm.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./arm.js")>();
  return {
    ...actual,
    createReadonlyShare: vi.fn(async (authority: unknown, input: unknown) => {
      created.push({ authority, input });
      return {
        ok: true,
        view: { shareId: "33333333-3333-4333-8333-333333333333" },
        link: `https://p1.example/__a2a__/read/${"A".repeat(43)}`, // secret-scan-ok: a made-up token of the right shape
      };
    }),
  };
});

import { applyShareRequest } from "../files/share-request-apply.js";

afterEach(() => {
  created.length = 0;
});

const CHAT = "agent:general:dashboard:asking";

function record(change: ShareRequestChange): PermissionRequestRecord {
  return {
    id: "decision-7",
    requesterId: "general",
    requesterName: "General",
    targetId: "general",
    targetName: "General",
    change,
    question: "General asks to make a read-only copy",
    asked: "make a read-only copy",
    sessionKey: CHAT,
    status: "approved",
    createdAtMs: 1,
    expiresAtMs: 2,
  };
}

describe("a Live copy an agent suggested", () => {
  it("is made only by the approved card, with the settings the card showed, its link in the copy box", async () => {
    const change: ShareRequestChange = {
      kind: "share",
      action: "create",
      shareKind: "readonly",
      name: "Spring shoot",
      includeToolDetails: false,
      operatorLabel: "name",
      expiresInDays: null,
      live: true,
      access: "signed_in",
      includeFiles: true,
      files: [{ workspaceId: "ws-1", path: "docs/plan.md" }],
    };
    const applied = await applyShareRequest(record(change), change);
    expect(created).toEqual([
      {
        authority: { kind: "decision", requestId: "decision-7" },
        input: expect.objectContaining({
          sessionKey: CHAT,
          live: true,
          access: "signed_in",
          includeFiles: true,
          files: [{ workspaceId: "ws-1", path: "docs/plan.md" }],
        }),
      },
    ]);
    expect(applied).toMatchObject({ outcomeData: { copy: { kind: "share_link" } } });
  });
});
