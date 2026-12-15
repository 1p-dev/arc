import { describe, expect, it, vi } from "vitest";
import { JOURNAL_LIMIT, readSnapshot, type Request } from "@/components/org-popup/org-snapshot";
import { touchesSnapshot } from "@/components/org-popup/useOrgSnapshot";
import { ADA, DIVISIONS, ENTRIES, MAI, NOW, SESSIONS, snapshot } from "./org-popup-fixtures";

const ok = (payload: unknown) => ({ ok: true, payload });

function requests(map: Record<string, unknown>): Request {
  return vi.fn(async (method: string) => (method in map ? (map[method] as never) : { ok: false, error: { message: "no" } }));
}

const TREE = ok({ ok: true, rootKey: MAI, sessions: SESSIONS, divisions: DIVISIONS, truncated: false });
const JOURNAL = ok({ ok: true, entries: ENTRIES, nextCursor: null });

describe("reading the organisation pop-up snapshot", () => {
  it("reads only arc.tree and journal.query, never arc.needs, arc.waiting, or session_index.list", async () => {
    const request = requests({ "arc.tree": TREE, "journal.query": JOURNAL });
    const read = await readSnapshot(request, MAI, NOW);
    expect(read?.inArc).toBe(true);
    expect(read?.sessions).toHaveLength(SESSIONS.length);
    expect(read?.divisions).toEqual(DIVISIONS);
    expect(read?.entries).toEqual(ENTRIES);
    expect(request).toHaveBeenCalledWith("arc.tree", { sessionKey: MAI, limit: 300 });
    expect(request).toHaveBeenCalledWith("journal.query", {
      sessionKey: MAI,
      scope: "tree",
      history: true,
      runtime: true,
      limit: JOURNAL_LIMIT,
    });
    expect(request).not.toHaveBeenCalledWith("arc.needs", expect.anything());
    expect(request).not.toHaveBeenCalledWith("arc.waiting", expect.anything());
    expect(request).not.toHaveBeenCalledWith("session_index.list", expect.anything());
  });

  it("keeps the tree when journal.query fails or throws", async () => {
    const request: Request = vi.fn(async (method: string) => {
      if (method === "arc.tree") return TREE;
      throw new Error("journal unavailable");
    });
    const read = await readSnapshot(request, MAI, NOW);
    expect(read?.sessions).toHaveLength(SESSIONS.length);
    expect(read?.entries).toEqual([]);
  });

  it("falls back to session_team.tree when arc.tree is refused, and returns null when both fail", async () => {
    const rows = [{ key: MAI, depth: 0, agentId: "main", displayName: "Mai", status: "running" }];
    const fallback = await readSnapshot(
      requests({
        "session_team.tree": ok({ tree: { rootKey: MAI, rows, truncated: false } }),
        "journal.query": JOURNAL,
      }),
      MAI,
      NOW,
    );
    expect(fallback?.inArc).toBe(false);
    expect(fallback?.sessions[0]).toMatchObject({ key: MAI, title: "Mai", state: "running" });
    expect(await readSnapshot(requests({ "journal.query": JOURNAL }), MAI, NOW)).toBeNull();
  });
});

describe("which arc.changed events refresh the snapshot", () => {
  const snap = snapshot();

  it("refreshes on journal writes in this arc, not another arc", () => {
    expect(touchesSnapshot({ what: "journal", rootKey: MAI, sessionKey: "x" }, snap)).toBe(true);
    expect(touchesSnapshot({ what: "journal", rootKey: "agent:main:other", sessionKey: "x" }, snap)).toBe(false);
  });

  it("refreshes on session updates for sessions in the tree, not strangers", () => {
    expect(touchesSnapshot({ what: "session", sessionKey: ADA }, snap)).toBe(true);
    expect(touchesSnapshot({ what: "session", sessionKey: "agent:stranger" }, snap)).toBe(false);
  });

  it("treats unknown shapes or empty snapshots as touching", () => {
    expect(touchesSnapshot({ what: "journal", rootKey: "x" }, null)).toBe(true);
    expect(touchesSnapshot("odd", snap)).toBe(true);
  });
});
