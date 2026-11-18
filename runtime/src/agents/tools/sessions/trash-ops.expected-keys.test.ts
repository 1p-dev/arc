import { describe, expect, it, vi } from "vitest";
import type { LoopbackGatewayClient } from "../../../gateway/loopback/client.js";
import { runDeleteOp } from "./trash-ops.js";

/**
 * The permanent delete with a purge's count: a tree that names any chat the card did not count (a live chat linked
 * under the trashed one, or a chat trashed under it since) is refused before it is moved and before anything is
 * deleted. Without the count, the old callers (oc_sessions_delete, oc_sessions_batch) delete the tree as they find it.
 */

const ROOT = "agent:main:root";
const LIVE = "agent:main:live-child";
const LATE = "agent:main:trashed-late";

type Item = { key: string; parentKey: string | null; parentRelation: null; sessionId: string; generationIds: string[] };
const item = (key: string): Item => ({
  key,
  parentKey: null,
  parentRelation: null,
  sessionId: `${key}-generation`,
  generationIds: [`${key}-generation`],
});

/** A gateway whose live group and Trash tree are given; it records every method called. */
function gateway(options: { liveChildren?: string[]; trashTree?: string[] }) {
  const calls: string[] = [];
  const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
    calls.push(method);
    switch (method) {
      case "chat.abort":
        return {};
      case "session_group.get":
        return {
          activeKey: ROOT,
          members: [
            { key: ROOT, sessionId: `${ROOT}-generation`, childKeys: options.liveChildren ?? [] },
            ...(options.liveChildren ?? []).map((key) => ({ key, sessionId: `${key}-generation`, childKeys: [] })),
          ],
        };
      case "trash.move":
        return { moved: true, items: (options.trashTree ?? [ROOT]).map(item) };
      case "sessions.delete":
        return { storeVerified: true, purgeVerified: true, linksVerified: true, purgeOutcome: "deleted" };
      case "trash.purge":
        return { purged: true, sessionKeys: params.verifiedSessionKeys };
      default:
        throw new Error(`unexpected ${method}`);
    }
  });
  return { client: { request } as unknown as LoopbackGatewayClient, calls };
}

describe("a permanent delete held to a purge's count", () => {
  it("refuses a tree with a live chat linked under it before moving or deleting anything", async () => {
    const { client, calls } = gateway({ liveChildren: [LIVE] });

    await expect(runDeleteOp(client, ROOT, "permanent", new Set([ROOT]))).rejects.toThrow(
      `trash_purge_tree_uncounted:${LIVE}`,
    );
    expect(calls).not.toContain("trash.move");
    expect(calls).not.toContain("sessions.delete");
    expect(calls).not.toContain("trash.purge");
  });

  it("refuses a Trash tree that grew since the card, before any transcript is deleted", async () => {
    const { client, calls } = gateway({ trashTree: [ROOT, LATE] });

    await expect(runDeleteOp(client, ROOT, "permanent", new Set([ROOT]))).rejects.toThrow(
      `trash_purge_tree_uncounted:${LATE}`,
    );
    expect(calls).not.toContain("sessions.delete");
    expect(calls).not.toContain("trash.purge");
  });

  it("deletes the counted tree, and without a count deletes as the old callers always did", async () => {
    const counted = gateway({ trashTree: [ROOT, LATE] });
    await expect(runDeleteOp(counted.client, ROOT, "permanent", new Set([ROOT, LATE]))).resolves.toMatchObject({
      canonicalKey: ROOT,
      storeDeleted: true,
    });
    expect(counted.calls.filter((method) => method === "sessions.delete")).toHaveLength(2);

    const uncounted = gateway({ trashTree: [ROOT, LATE] });
    await expect(runDeleteOp(uncounted.client, ROOT, "permanent")).resolves.toMatchObject({ storeDeleted: true });
    expect(uncounted.calls).toContain("trash.purge");
  });
});
