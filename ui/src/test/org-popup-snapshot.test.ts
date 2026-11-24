import { describe, expect, it, vi } from "vitest";
import { readSnapshot, type Request } from "@/components/org-popup/org-snapshot";
import { touchesSnapshot } from "@/components/org-popup/useOrgSnapshot";
import { MAI, NOW, SESSIONS, snapshot, waiting } from "./org-popup-fixtures";

const ok = (payload: unknown) => ({ ok: true, payload });

function requests(map: Record<string, unknown>): Request {
  return vi.fn(async (method: string) => (method in map ? (map[method] as never) : { ok: false, error: { message: "no" } }));
}

describe("reading the pop-up's snapshot", () => {
  it("in an arc: the tree, what waits, and the recent chats from the tree", async () => {
    const request = requests({
      "arc.tree": ok({ ok: true, rootKey: MAI, sessions: SESSIONS, divisions: [{ id: "ui", name: "Arc UI" }], truncated: false }),
      "arc.waiting": ok({ ok: true, items: [waiting()], truncated: false }),
    });
    const read = await readSnapshot(request, MAI, NOW);
    expect(read?.inArc).toBe(true);
    expect(read?.waiting).toHaveLength(1);
    expect(read?.recent.length).toBeGreaterThan(0);
    expect(request).not.toHaveBeenCalledWith("session_index.list", expect.anything());
  });

  it("asks for as many waiting entries as it may, so notes cannot push a question past the cut, and says when even that cut the list", async () => {
    const answer = (truncated: boolean) =>
      requests({
        "arc.tree": ok({ ok: true, rootKey: MAI, sessions: SESSIONS, divisions: [{ id: "ui", name: "Arc UI" }], truncated: false }),
        "arc.waiting": ok({ ok: true, items: [waiting()], truncated }),
      });
    const request = answer(true);
    const read = await readSnapshot(request, MAI, NOW);
    expect(request).toHaveBeenCalledWith("arc.waiting", { sessionKey: MAI, limit: 200 });
    expect(read).toMatchObject({ waitingTruncated: true, truncated: true });
    expect(await readSnapshot(answer(false), MAI, NOW)).toMatchObject({ waitingTruncated: false, truncated: false });
  });

  it("outside an arc: the chat's own team and the session index's recent chats", async () => {
    const lone = SESSIONS.map((s) => ({ ...s, divisionId: null, divisionName: null }));
    const request = requests({
      "arc.tree": ok({ ok: true, rootKey: MAI, sessions: lone, divisions: [], truncated: false }),
      "arc.waiting": ok({ ok: true, items: [] }),
      "session_index.list": ok({ sessions: [{ sessionKey: "agent:main:chat:z", agentId: "main", title: "Lunch plan", updatedAt: "2026-11-23T20:00:00Z" }], total: 1 }),
    });
    const read = await readSnapshot(request, MAI, NOW);
    expect(read?.inArc).toBe(false);
    expect(read?.recent.map((r) => r.title)).toEqual(["Lunch plan"]);
  });

  it("falls back to the team tree when arc.tree is refused, and to nothing when both are", async () => {
    const rows = [{ key: MAI, depth: 0, agentId: "main", displayName: "Mai", status: "running" }];
    const fallback = await readSnapshot(requests({ "session_team.tree": ok({ tree: { rootKey: MAI, rows, truncated: false } }) }), MAI, NOW);
    expect(fallback?.sessions[0]).toMatchObject({ key: MAI, title: "Mai", state: "running" });
    expect(await readSnapshot(requests({}), MAI, NOW)).toBeNull();
  });

  it("a waiting read that fails leaves the tree on screen with nothing waiting", async () => {
    const read = await readSnapshot(requests({ "arc.tree": ok({ ok: true, rootKey: MAI, sessions: SESSIONS, divisions: [] }) }), MAI, NOW);
    expect(read?.waiting).toEqual([]);
  });
});

describe("which arc.changed events matter", () => {
  const snap = snapshot();
  it("a journal write in this arc does, in another arc does not", () => {
    expect(touchesSnapshot({ what: "journal", rootKey: MAI, sessionKey: "x" }, snap)).toBe(true);
    expect(touchesSnapshot({ what: "journal", rootKey: "agent:main:other", sessionKey: "x" }, snap)).toBe(false);
  });
  it("a session or division change of a session in the tree does, of any other does not", () => {
    expect(touchesSnapshot({ what: "session", sessionKey: SESSIONS[1].key }, snap)).toBe(true);
    expect(touchesSnapshot({ what: "session", sessionKey: "agent:stranger" }, snap)).toBe(false);
  });
  it("with nothing held yet, or a shape it does not know, a read is cheap and counts", () => {
    expect(touchesSnapshot({ what: "journal", rootKey: "x" }, null)).toBe(true);
    expect(touchesSnapshot("odd", snap)).toBe(true);
  });
});
